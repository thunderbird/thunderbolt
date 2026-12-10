/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgModel, orgProviderConnection } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { InferenceProviderType, ManagedInferenceIdentity } from '@/inference/usage-ledger'
import { isOrgCreatableProvider, type OrgProviderType } from '@shared/org-connections'
import { parseOrgModelId } from '@shared/org-model-id'
import type { OrgResourceOrigin } from '@shared/org-resources'
import {
  type CreateOrgModelsBody,
  type MemberOrgModel,
  type OrgModelCatalogResult,
  type OrgModelTestResult,
  orgModelWires,
  type UpdateOrgModelBody,
} from '@shared/org-models'
import { defaultModels, type ImageSupport } from '@shared/defaults/models'
import { APIError } from 'better-auth'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { loadMemberGroups, type MemberGroups } from './access'
import { findConnection } from './connections'
import { deploymentConnectionRowWhere } from './deployment-providers'
import { fetchOrgModelCatalog, testOrgModelUpstream } from './model-upstream'
import { orgInvalidRequest, orgSecretUrlChanged } from './resource-secrets'
import { OrgSecretNotFoundError, OrgSecretUrlMismatchError, readOrgSecretForUrl } from './secrets'
import type { OrgUpstreamDeps } from './upstream'

/*
 * The models an admin adds on the org's connections (`origin = 'admin'`). A model lives only while
 * its connection does: every read joins a live connection whose provider has a wire, so a removed
 * connection takes its models out of every list without a write to them. Removal is a soft delete.
 * The deployment rows (`origin = 'deployment'`) are the catalog switches, which no read here returns.
 */

export type OrgModelView = {
  id: string
  providerConnectionId: string
  connectionName: string
  provider: OrgProviderType
  connectionEnabled: boolean
  name: string
  model: string
  enabled: boolean
  toolUsage: boolean
  imageSupport: ImageSupport | null
  createdAt: Date
  updatedAt: Date
}

const modelNotFound = () => new APIError('NOT_FOUND', { message: 'Model not found', code: 'ORG_MODEL_NOT_FOUND' })

const modelTaken = () =>
  new APIError('CONFLICT', { message: 'The connection already has this model', code: 'ORG_MODEL_TAKEN' })

const connectionDisabled = () =>
  new APIError('CONFLICT', { message: 'The connection is turned off', code: 'ORG_CONNECTION_DISABLED' })

const wireProviders = Object.keys(orgModelWires) as (keyof typeof orgModelWires)[]

/**
 * The current org's live admin models on a live admin connection whose provider has a wire. A deployment
 * connection runs the built-in models, metered by the ledger, so it never runs an org model.
 */
const liveAdminModels = () =>
  and(
    eq(orgModel.orgId, getCurrentOrganizationId()),
    eq(orgModel.origin, 'admin'),
    isNull(orgModel.deletedAt),
    isNull(orgProviderConnection.deletedAt),
    eq(orgProviderConnection.origin, 'admin'),
    inArray(orgProviderConnection.provider, wireProviders),
  )

const viewColumns = {
  id: orgModel.id,
  providerConnectionId: orgProviderConnection.id,
  connectionName: orgProviderConnection.name,
  provider: orgProviderConnection.provider,
  connectionEnabled: orgProviderConnection.enabled,
  name: orgModel.name,
  model: orgModel.model,
  enabled: orgModel.enabled,
  toolUsage: orgModel.toolUsage,
  imageSupport: orgModel.imageSupport,
  createdAt: orgModel.createdAt,
  updatedAt: orgModel.updatedAt,
}

const selectViews = (database: QueryableDatabase) =>
  database
    .select(viewColumns)
    .from(orgModel)
    .innerJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))

type ViewRow = Awaited<ReturnType<ReturnType<typeof selectViews>['where']>>[number]

/** An admin row always has a name and a model id (the table's check); a null reads as blank. */
const toView = ({ name, model, ...row }: ViewRow): OrgModelView => ({ ...row, name: name ?? '', model: model ?? '' })

/** The org's models by name, each with its connection's name and state. */
export const listOrgModels = async (database: QueryableDatabase): Promise<OrgModelView[]> => {
  const rows = await selectViews(database).where(liveAdminModels()).orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.map(toView)
}

/** One model, or a 404 `ORG_MODEL_NOT_FOUND`. */
const getOrgModel = async (database: QueryableDatabase, id: string): Promise<OrgModelView> => {
  const [row] = await selectViews(database).where(and(eq(orgModel.id, id), liveAdminModels()))
  if (!row) {
    throw modelNotFound()
  }
  return toView(row)
}

/**
 * The live connection `id` in this org, for a model: missing or removed is a 404, and a provider
 * with no wire, or a deployment connection, a 422. In a transaction, `forUpdate` locks it until the
 * transaction ends.
 */
const findModelConnection = async (database: QueryableDatabase, id: string, options: { forUpdate?: boolean } = {}) => {
  const row = await findConnection(database, id, options)
  if (!isOrgCreatableProvider(row.provider) || row.origin !== 'admin') {
    throw orgInvalidRequest()
  }
  return { ...row, provider: row.provider }
}

/** The first of each model id in the batch, trimmed. */
const dedupeByModel = (models: CreateOrgModelsBody['models']) => {
  const seen = new Set<string>()
  return models
    .map((entry) => ({ ...entry, model: entry.model.trim() }))
    .filter((entry) => {
      if (seen.has(entry.model)) {
        return false
      }
      seen.add(entry.model)
      return true
    })
}

/**
 * Add models on a live, enabled connection, and answer with them by name, created or already there. A model
 * id the connection already has live is skipped, as the member's own add does. A turned-off
 * connection is a 409 `ORG_CONNECTION_DISABLED`; the rows and their audit events are written together.
 */
export const createOrgModels = async (
  database: typeof DbType,
  { providerConnectionId, models, actorId }: CreateOrgModelsBody & { actorId: string },
): Promise<OrgModelView[]> => {
  const batch = dedupeByModel(models)
  const ids = await database.transaction(async (tx) => {
    const connection = await findModelConnection(tx, providerConnectionId, { forUpdate: true })
    if (!connection.enabled) {
      throw connectionDisabled()
    }
    const existing = await tx
      .select({ id: orgModel.id, model: orgModel.model })
      .from(orgModel)
      .where(
        and(
          eq(orgModel.orgId, getCurrentOrganizationId()),
          eq(orgModel.origin, 'admin'),
          eq(orgModel.providerConnectionId, connection.id),
          isNull(orgModel.deletedAt),
          inArray(
            orgModel.model,
            batch.map((entry) => entry.model),
          ),
        ),
      )
    const existingIds = new Map(existing.map((row) => [row.model, row.id]))
    const created = batch
      .filter((entry) => !existingIds.has(entry.model))
      .map((entry) => ({ ...entry, id: crypto.randomUUID() }))
    for (const { id, name, model, toolUsage, imageSupport } of created) {
      await tx.insert(orgModel).values({
        id,
        orgId: getCurrentOrganizationId(),
        providerConnectionId: connection.id,
        origin: 'admin',
        name,
        model,
        toolUsage: toolUsage ?? true,
        imageSupport: imageSupport ?? null,
        createdBy: actorId,
      })
      await insertAuditEvent(tx, {
        action: 'org_model.created',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'org_model', id },
        metadata: { name, model, providerConnectionId: connection.id },
      })
    }
    const createdIds = new Map(created.map((entry) => [entry.model, entry.id]))
    return batch.flatMap((entry) => existingIds.get(entry.model) ?? createdIds.get(entry.model) ?? [])
  })
  const rows = await selectViews(database)
    .where(and(inArray(orgModel.id, ids), liveAdminModels()))
    .orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.map(toView)
}

/** The live admin model `id` in this org on a live connection, locked for the rest of the transaction. */
const findLiveModel = async (tx: QueryableDatabase, id: string) => {
  const [row] = await tx
    .select({ model: orgModel })
    .from(orgModel)
    .innerJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .where(and(eq(orgModel.id, id), liveAdminModels()))
    .for('update', { of: orgModel })
  if (!row) {
    throw modelNotFound()
  }
  return row.model
}

const auditedFields = ['name', 'model', 'toolUsage', 'enabled'] as const

/**
 * Refuse moving `current` onto a model id its connection already has live: a 409 `ORG_MODEL_TAKEN`.
 * The connection row is locked first, as create locks it, so a concurrent add can't slip in.
 */
const refuseTakenModel = async (tx: QueryableDatabase, current: typeof orgModel.$inferSelect, model: string) => {
  const connectionId = current.providerConnectionId ?? ''
  await findModelConnection(tx, connectionId, { forUpdate: true })
  const [taken] = await tx
    .select({ id: orgModel.id })
    .from(orgModel)
    .where(
      and(
        eq(orgModel.orgId, getCurrentOrganizationId()),
        eq(orgModel.origin, 'admin'),
        eq(orgModel.providerConnectionId, connectionId),
        eq(orgModel.model, model),
        isNull(orgModel.deletedAt),
      ),
    )
  if (taken && taken.id !== current.id) {
    throw modelTaken()
  }
}

/** Rename a model, change its model id or tool use, or turn it on or off. A change to nothing writes nothing. */
export const updateOrgModel = async (
  database: typeof DbType,
  { id, patch, actorId }: { id: string; patch: UpdateOrgModelBody; actorId: string },
): Promise<OrgModelView> => {
  const next = { ...patch, ...(patch.model !== undefined && { model: patch.model.trim() }) }
  await database.transaction(async (tx) => {
    const current = await findLiveModel(tx, id)
    const changes = Object.fromEntries(
      auditedFields
        .filter((field) => next[field] !== undefined && next[field] !== current[field])
        .map((field) => [field, { from: current[field], to: next[field] }]),
    )
    if (Object.keys(changes).length === 0) {
      return
    }
    const repointed = 'model' in changes
    if (repointed) {
      await refuseTakenModel(tx, current, next.model ?? '')
    }
    await tx
      .update(orgModel)
      // A repointed model's image support was the old model's; it reads as unknown until told again.
      .set(repointed ? { ...next, imageSupport: null } : next)
      .where(and(eq(orgModel.id, id), eq(orgModel.orgId, getCurrentOrganizationId())))
    await insertAuditEvent(tx, {
      action: 'org_model.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_model', id },
      changes,
    })
  })
  return getOrgModel(database, id)
}

/** Remove a model: a soft delete. */
export const deleteOrgModel = async (database: typeof DbType, { id, actorId }: { id: string; actorId: string }) =>
  database.transaction(async (tx) => {
    const current = await findLiveModel(tx, id)
    await tx
      .update(orgModel)
      .set({ deletedAt: new Date() })
      .where(and(eq(orgModel.id, id), eq(orgModel.orgId, getCurrentOrganizationId())))
    await insertAuditEvent(tx, {
      action: 'org_model.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_model', id },
      metadata: { name: current.name },
    })
  })

/** The key bound to `url`, or a 409 `ORG_SECRET_URL_CHANGED` when it was rebound or cleared meanwhile. */
const readKeyForUrl = async (database: QueryableDatabase, secretId: string, url: string) => {
  try {
    return await readOrgSecretForUrl(database, secretId, url)
  } catch (error) {
    if (error instanceof OrgSecretUrlMismatchError || error instanceof OrgSecretNotFoundError) {
      throw orgSecretUrlChanged()
    }
    throw error
  }
}

/** The connection's stored URL and the key bound to it, for a call to its provider. */
const connectionUpstream = async (database: QueryableDatabase, providerConnectionId: string) => {
  const connection = await findModelConnection(database, providerConnectionId)
  const key = connection.secretId ? await readKeyForUrl(database, connection.secretId, connection.url) : null
  return { provider: connection.provider, url: connection.url, key }
}

/** The models a connection's provider lists, read on the server with its stored key. Changes nothing. */
export const listOrgModelCatalog = async (
  database: QueryableDatabase,
  providerConnectionId: string,
  deps: OrgUpstreamDeps = {},
): Promise<OrgModelCatalogResult> =>
  fetchOrgModelCatalog(await connectionUpstream(database, providerConnectionId), deps)

/** Check a model answers on a connection, with its stored key, and whether it takes tools. Changes nothing. */
export const testOrgModel = async (
  database: QueryableDatabase,
  { providerConnectionId, model }: { providerConnectionId: string; model: string },
  deps: OrgUpstreamDeps = {},
): Promise<OrgModelTestResult> => {
  const { provider, url, key } = await connectionUpstream(database, providerConnectionId)
  return testOrgModelUpstream({ wire: orgModelWires[provider], url, key }, model.trim(), deps)
}

/**
 * The org models the caller may use: every enabled, live one on an enabled, live connection whose
 * provider has a wire, by name. A member (`groups`) gets all of them; an anonymous user or a non-member
 * (`null`) only those open to everyone. Never the upstream model id, the URL or the connection; only the
 * connection's provider type, for the caller's label and icon.
 */
export const listMemberModels = async (
  database: QueryableDatabase,
  groups: MemberGroups | null,
): Promise<MemberOrgModel[]> => {
  const rows = await database
    .select({
      id: orgModel.id,
      name: orgModel.name,
      vendor: orgModel.vendor,
      description: orgModel.description,
      provider: orgProviderConnection.provider,
      toolUsage: orgModel.toolUsage,
      isConfidential: orgModel.isConfidential,
      startWithReasoning: orgModel.startWithReasoning,
      reasoningEffort: orgModel.reasoningEffort,
      supportsParallelToolCalls: orgModel.supportsParallelToolCalls,
      contextWindow: orgModel.contextWindow,
      imageSupport: orgModel.imageSupport,
    })
    .from(orgModel)
    .innerJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .where(
      and(
        liveAdminModels(),
        eq(orgModel.enabled, true),
        eq(orgProviderConnection.enabled, true),
        groups === null ? eq(orgModel.visibility, 'everyone') : undefined,
      ),
    )
    .orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.flatMap(({ provider, name, ...row }) =>
    isOrgCreatableProvider(provider) ? [{ ...row, name: name ?? '', provider, wire: orgModelWires[provider] }] : [],
  )
}

/** The tokens a request may use when its model states no context window: the largest the bundle ships. */
export const fallbackContextWindow = Math.max(...defaultModels.map(({ contextWindow }) => contextWindow ?? 0))

/** Old Tinfoil slugs the bundle no longer lists, still answered for released apps. They have no row. */
const legacyTinfoilSlugs: ReadonlySet<string> = new Set(['glm-5-2', 'deepseek-v4-flash', 'glm-5-3-flash'])

/** The longest model id the resolver looks up; anything longer is no id of ours. */
const maxModelIdLength = 255

/** Who calls: the session's user. `isAnonymous` is required so no caller forgets it. */
export type ModelCallUser = { id: string; isAnonymous?: boolean | null }

/** The connection a call dials. Admin connections hold their key in `secretId`; deployment ones are read by provider. */
export type ModelCallConnection = {
  id: string
  provider: InferenceProviderType
  origin: OrgResourceOrigin
  url: string
  secretId: string | null
}

type OrgModelRow = typeof orgModel.$inferSelect

/** What a chat call finds for a model id: one that can run, one that can't right now, or none by that id. */
export type ResolvedModel =
  | {
      state: 'ready'
      /** The model's row; null for a legacy Tinfoil slug, which has none. */
      row: OrgModelRow | null
      connection: ModelCallConnection
      identity: ManagedInferenceIdentity
      /** The tokens one request can use, prompt and output together. */
      contextWindow: number
      /** The most one reply can write; the context window when the model states no limit. */
      maxOutputTokens: number
    }
  | { state: 'unavailable' }
  | { state: 'unknown' }

const isInferenceProvider = (provider: OrgProviderType): provider is InferenceProviderType =>
  isOrgCreatableProvider(provider) || provider === 'tinfoil'

const callConnectionColumns = {
  id: orgProviderConnection.id,
  provider: orgProviderConnection.provider,
  origin: orgProviderConnection.origin,
  url: orgProviderConnection.url,
  secretId: orgProviderConnection.secretId,
  enabled: orgProviderConnection.enabled,
  deletedAt: orgProviderConnection.deletedAt,
}

/** `connection` if a call may use it: live, on and of a provider that holds models. */
const usableConnection = ({
  enabled,
  deletedAt,
  ...connection
}: {
  id: string
  provider: OrgProviderType
  origin: OrgResourceOrigin
  url: string
  secretId: string | null
  enabled: boolean
  deletedAt: Date | null
}): ModelCallConnection | null =>
  enabled && deletedAt === null && isInferenceProvider(connection.provider)
    ? { ...connection, provider: connection.provider }
    : null

/** The deployment Tinfoil connection, which answers the legacy slugs. */
const legacyTinfoilCall = async (database: QueryableDatabase, slug: string): Promise<ResolvedModel> => {
  const [row] = await database
    .select(callConnectionColumns)
    .from(orgProviderConnection)
    .where(deploymentConnectionRowWhere('tinfoil'))
  const connection = row ? usableConnection(row) : null
  if (!connection) {
    return { state: 'unavailable' }
  }
  const contextWindow = Math.max(
    ...defaultModels.filter(({ provider }) => provider === 'tinfoil').map((model) => model.contextWindow ?? 0),
  )
  return {
    state: 'ready',
    row: null,
    connection,
    identity: { provider: 'tinfoil', model: slug },
    contextWindow,
    maxOutputTokens: contextWindow,
  }
}

/**
 * The model a chat call names, as it may run for `user`. `wireId` is `org:<id>` for an admin-added model or a
 * slug for a seeded one; the legacy Tinfoil slugs have no row and run on the deployment Tinfoil connection for
 * everyone. Unavailable when the model or its connection is removed or off, the connection is missing, or the
 * model is members-only and the caller is not a member (`isMember` is asked only then). An id that names nothing
 * is `unknown`, which each route answers as it always has.
 */
export const resolveModelForCall = async (
  database: QueryableDatabase,
  wireId: string,
  user: ModelCallUser,
  isMember: (userId: string) => Promise<boolean>,
): Promise<ResolvedModel> => {
  const orgModelId = parseOrgModelId(wireId)
  if (orgModelId !== null && orgModelId.length > maxModelIdLength) {
    return { state: 'unavailable' }
  }
  const [found] = await database
    .select({ model: orgModel, connection: callConnectionColumns })
    .from(orgModel)
    .leftJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .where(
      and(
        eq(orgModel.orgId, getCurrentOrganizationId()),
        orgModelId === null
          ? eq(orgModel.catalogModel, wireId)
          : and(eq(orgModel.id, orgModelId), eq(orgModel.origin, 'admin')),
      ),
    )
  if (!found) {
    if (orgModelId !== null) {
      return { state: 'unavailable' }
    }
    return legacyTinfoilSlugs.has(wireId) ? legacyTinfoilCall(database, wireId) : { state: 'unknown' }
  }
  const { model: row } = found
  const connection = found.connection?.id ? usableConnection(found.connection) : null
  if (row.deletedAt !== null || !row.enabled || !row.model || !connection || row.origin !== connection.origin) {
    return { state: 'unavailable' }
  }
  if (row.visibility === 'members' && (user.isAnonymous || !(await isMember(user.id)))) {
    return { state: 'unavailable' }
  }
  const contextWindow = row.contextWindow ?? fallbackContextWindow
  return {
    state: 'ready',
    row,
    connection,
    identity: { provider: connection.provider, model: row.model },
    contextWindow,
    maxOutputTokens: row.maxOutputTokens ?? contextWindow,
  }
}

/** Whether `userId` is a member with access now, read from the auth adapter. */
export const createMembershipCheck =
  (auth: Auth, database: QueryableDatabase) =>
  async (userId: string): Promise<boolean> => {
    const { adapter } = await auth.$context
    return (await loadMemberGroups({ adapter, database }, userId)) !== null
  }
