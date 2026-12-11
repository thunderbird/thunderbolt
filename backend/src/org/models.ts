/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { inferencePrices, orgModel, orgProviderConnection } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { InferenceProviderType, ManagedInferenceIdentity } from '@/inference/usage-ledger'
import { isOrgCreatableProvider, type OrgProviderType } from '@shared/org-connections'
import type { OrgResourceOrigin } from '@shared/org-resources'
import {
  type CreateOrgModelsBody,
  type MemberOrgModel,
  nanoToUsdPerMTok,
  type OrgModelCatalogResult,
  type OrgModelPricesInput,
  type OrgModelPricesResponse,
  type OrgModelTestResult,
  type OrgModelVisibility,
  orgModelWires,
  type UpdateOrgModelBody,
  usdPerMTokToNano,
} from '@shared/org-models'
import { defaultModels } from '@shared/defaults/models'
import { type ImageSupport } from '@shared/models'
import { APIError } from 'better-auth'
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL } from 'drizzle-orm'
import { loadMemberGroups, type MemberGroups } from './access'
import { findConnection } from './connections'
import { deploymentConnectionRowWhere } from './deployment-providers'
import { createConfidentialTransport } from '@/inference/model-probe'
import { fetchOrgModelCatalog, testOrgModelUpstream } from './model-upstream'
import { orgInvalidRequest, orgSecretUrlChanged } from './resource-secrets'
import { OrgSecretNotFoundError, OrgSecretUrlMismatchError, readOrgSecretForUrl } from './secrets'
import type { OrgUpstreamDeps } from './upstream'

/*
 * The org's models: the built-in ones (seeded rows, `origin = 'deployment'`) and the ones an admin adds. Every
 * live row is listed and edited alike, on any connection that can hold a model. A row whose connection is
 * removed drops out of every read without a write; one with no connection (a built-in model whose key was
 * never set) is listed and reads as off. Removal is a soft delete, and adding a removed model back restores it.
 */

type OrgModelPriceView = { input: number; output: number; cacheRead: number | null }

export type OrgModelView = {
  id: string
  providerConnectionId: string | null
  connectionName: string | null
  provider: OrgProviderType | null
  connectionEnabled: boolean
  name: string
  model: string
  enabled: boolean
  toolUsage: boolean
  imageSupport: ImageSupport | null
  visibility: OrgModelVisibility
  prices: OrgModelPriceView | null
  createdAt: Date
  updatedAt: Date
}

const modelNotFound = () => new APIError('NOT_FOUND', { message: 'Model not found', code: 'ORG_MODEL_NOT_FOUND' })

const modelTaken = () =>
  new APIError('CONFLICT', { message: 'The connection already has this model', code: 'ORG_MODEL_TAKEN' })

const priceRequired = () =>
  new APIError('BAD_REQUEST', {
    message: 'The new model id has no prices; send them',
    code: 'ORG_MODEL_PRICE_REQUIRED',
  })

const connectionDisabled = () =>
  new APIError('CONFLICT', { message: 'The connection is turned off', code: 'ORG_CONNECTION_DISABLED' })

const wireProviders = Object.keys(orgModelWires) as (keyof typeof orgModelWires)[]

/** The providers whose connections hold models: those with a wire, and Tinfoil, whose models the sealed transport serves. */
const modelProviders = [...wireProviders, 'tinfoil'] as const

type ModelProvider = (typeof modelProviders)[number]

const isModelProvider = (provider: string): provider is ModelProvider =>
  (modelProviders as readonly string[]).includes(provider)

/**
 * The current org's live admin-added models on a live connection whose provider has a wire, deployment
 * connections included: the ones a member can add to their own list as `org:<id>`. Built-in models reach
 * members through the `/config` lineup and its deny list.
 */
const liveAdminModels = () =>
  and(
    eq(orgModel.orgId, getCurrentOrganizationId()),
    eq(orgModel.origin, 'admin'),
    isNull(orgModel.deletedAt),
    isNull(orgProviderConnection.deletedAt),
    inArray(orgProviderConnection.provider, wireProviders),
  )

/** The current org's live models, each on a live connection that can hold models or on none. */
const listedModels = () =>
  and(
    eq(orgModel.orgId, getCurrentOrganizationId()),
    isNull(orgModel.deletedAt),
    or(
      isNull(orgModel.providerConnectionId),
      and(isNull(orgProviderConnection.deletedAt), inArray(orgProviderConnection.provider, modelProviders)),
    ),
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
  visibility: orgModel.visibility,
  priceInput: inferencePrices.inputNanoUsdPerToken,
  priceOutput: inferencePrices.outputNanoUsdPerToken,
  priceCacheRead: inferencePrices.cacheReadNanoUsdPerToken,
  createdAt: orgModel.createdAt,
  updatedAt: orgModel.updatedAt,
}

const selectViews = (database: QueryableDatabase) =>
  database
    .select(viewColumns)
    .from(orgModel)
    .leftJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .leftJoin(
      inferencePrices,
      and(eq(inferencePrices.provider, orgProviderConnection.provider), eq(inferencePrices.model, orgModel.model)),
    )

type ViewRow = Awaited<ReturnType<ReturnType<typeof selectViews>['where']>>[number]

/** A stored price in USD per 1M tokens, or null when there is no row. */
const toPriceView = (
  input: bigint | null,
  output: bigint | null,
  cacheRead: bigint | null,
): OrgModelPriceView | null =>
  input === null || output === null
    ? null
    : {
        input: nanoToUsdPerMTok(input),
        output: nanoToUsdPerMTok(output),
        cacheRead: cacheRead === null ? null : nanoToUsdPerMTok(cacheRead),
      }

/** A row always has a name and a model id once seeded or added; a null reads as blank. */
const toView = ({
  name,
  model,
  connectionEnabled,
  priceInput,
  priceOutput,
  priceCacheRead,
  ...row
}: ViewRow): OrgModelView => ({
  ...row,
  name: name ?? '',
  model: model ?? '',
  connectionEnabled: connectionEnabled ?? false,
  prices: toPriceView(priceInput, priceOutput, priceCacheRead),
})

/** The org's models by name, each with its connection's name and state, visibility and prices. */
export const listOrgModels = async (database: QueryableDatabase): Promise<OrgModelView[]> => {
  const rows = await selectViews(database).where(listedModels()).orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.map(toView)
}

/** One model, or a 404 `ORG_MODEL_NOT_FOUND`. */
const getOrgModel = async (database: QueryableDatabase, id: string): Promise<OrgModelView> => {
  const [row] = await selectViews(database).where(and(eq(orgModel.id, id), listedModels()))
  if (!row) {
    throw modelNotFound()
  }
  return toView(row)
}

/**
 * The live connection `id` in this org, for a model: missing or removed is a 404, and a provider that
 * can't hold models a 422. In a transaction, `forUpdate` locks it until the transaction ends.
 */
const findModelConnection = async (database: QueryableDatabase, id: string, options: { forUpdate?: boolean } = {}) => {
  const row = await findConnection(database, id, options)
  if (!isModelProvider(row.provider)) {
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

type PriceTarget = { provider: string; model: string }

/** The price row of a provider type and upstream model, or undefined. */
const findPrice = async (tx: QueryableDatabase, { provider, model }: PriceTarget) => {
  const [row] = await tx
    .select()
    .from(inferencePrices)
    .where(and(eq(inferencePrices.provider, provider), eq(inferencePrices.model, model)))
  return row
}

/**
 * Write the price a model is sent, on its (provider type, upstream model) key, and answer with the audited
 * change, or null when it equals the stored one. An omitted `cacheRead` keeps the stored one; null clears it.
 */
const writePrices = async (tx: QueryableDatabase, target: PriceTarget, prices: OrgModelPricesInput) => {
  const current = await findPrice(tx, target)
  const input = usdPerMTokToNano(prices.input)
  const output = usdPerMTokToNano(prices.output)
  const cacheRead = prices.cacheRead == null ? prices.cacheRead : usdPerMTokToNano(prices.cacheRead)
  const unchanged =
    current !== undefined &&
    current.inputNanoUsdPerToken === input &&
    current.outputNanoUsdPerToken === output &&
    (cacheRead === undefined || current.cacheReadNanoUsdPerToken === cacheRead)
  if (unchanged) {
    return null
  }
  await tx
    .insert(inferencePrices)
    .values({
      ...target,
      inputNanoUsdPerToken: input,
      outputNanoUsdPerToken: output,
      cacheReadNanoUsdPerToken: cacheRead ?? null,
    })
    .onConflictDoUpdate({
      target: [inferencePrices.provider, inferencePrices.model],
      set: {
        inputNanoUsdPerToken: input,
        outputNanoUsdPerToken: output,
        // Undefined is left out of the update, so an omitted cache read keeps the stored one.
        cacheReadNanoUsdPerToken: cacheRead,
        updatedAt: new Date(),
      },
    })
  const next = await findPrice(tx, target)
  return {
    from: current
      ? toPriceView(current.inputNanoUsdPerToken, current.outputNanoUsdPerToken, current.cacheReadNanoUsdPerToken)
      : null,
    to: next ? toPriceView(next.inputNanoUsdPerToken, next.outputNanoUsdPerToken, next.cacheReadNanoUsdPerToken) : null,
  }
}

/**
 * Refuse a model id a Tinfoil connection has no row for, live or removed: the device seals each request with
 * the slug it already holds, so a model the app doesn't know can't be served. A 422 `ORG_INVALID_REQUEST`.
 */
const refuseUnlistedTinfoilModels = async (tx: QueryableDatabase, connectionId: string, models: string[]) => {
  const listed = new Set((await tinfoilModelRows(tx, connectionId)).map((row) => row.model))
  if (models.some((model) => !listed.has(model))) {
    throw orgInvalidRequest()
  }
}

/** The Tinfoil rows on a connection, live or removed: the model list its catalog shows. */
const tinfoilModelRows = async (tx: QueryableDatabase, connectionId: string) => {
  const rows = await tx
    .select({ model: orgModel.model, name: orgModel.name, imageSupport: orgModel.imageSupport })
    .from(orgModel)
    .where(
      and(
        eq(orgModel.orgId, getCurrentOrganizationId()),
        eq(orgModel.providerConnectionId, connectionId),
        isNotNull(orgModel.model),
      ),
    )
    .orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.flatMap(({ model, ...row }) => (model === null ? [] : [{ ...row, model }]))
}

/**
 * Add models on a live, enabled connection, and answer with them by name, created or already there. A model
 * id the connection already has live is skipped, as the member's own add does; one it had removed is restored
 * as it was (the most recent removal: id, name and visibility are kept), and a new one is inserted with the
 * visibility sent. Prices are written only for a model that sends them. A Tinfoil connection holds only its own
 * rows, so any other model id on it is a 422. A turned-off connection is a 409 `ORG_CONNECTION_DISABLED`; the
 * rows and their audit events are written together.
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
    const modelIds = batch.map((entry) => entry.model)
    if (connection.provider === 'tinfoil') {
      await refuseUnlistedTinfoilModels(tx, connection.id, modelIds)
    }
    const found = await tx
      .select()
      .from(orgModel)
      .where(
        and(
          eq(orgModel.orgId, getCurrentOrganizationId()),
          eq(orgModel.providerConnectionId, connection.id),
          inArray(orgModel.model, modelIds),
        ),
      )
      .orderBy(desc(orgModel.deletedAt))
    const resultIds: string[] = []
    for (const { model, name, toolUsage, imageSupport, visibility, prices } of batch) {
      const rows = found.filter((row) => row.model === model)
      const live = rows.find((row) => row.deletedAt === null)
      // Descending by removal time, so the first removed match is the most recent.
      const removed = rows.find((row) => row.deletedAt !== null)
      const id = live?.id ?? removed?.id ?? crypto.randomUUID()
      resultIds.push(id)
      if (!live) {
        const restoredOrNew = removed ?? { id, name }
        if (removed) {
          await tx
            .update(orgModel)
            .set({ deletedAt: null, enabled: true })
            .where(and(eq(orgModel.id, id), eq(orgModel.orgId, getCurrentOrganizationId())))
        } else {
          await tx.insert(orgModel).values({
            id,
            orgId: getCurrentOrganizationId(),
            providerConnectionId: connection.id,
            origin: 'admin',
            name,
            model,
            toolUsage: toolUsage ?? true,
            imageSupport: imageSupport ?? null,
            ...(visibility && { visibility }),
            createdBy: actorId,
          })
        }
        await insertAuditEvent(tx, {
          action: 'org_model.created',
          outcome: 'success',
          actor: { type: 'user', id: actorId },
          target: { type: 'org_model', id },
          metadata: {
            name: restoredOrNew.name,
            model,
            providerConnectionId: connection.id,
            ...(removed && { restored: true }),
          },
        })
      }
      const change = prices ? await writePrices(tx, { provider: connection.provider, model }, prices) : null
      if (change) {
        await insertAuditEvent(tx, {
          action: 'org_model.updated',
          outcome: 'success',
          actor: { type: 'user', id: actorId },
          target: { type: 'org_model', id },
          changes: { prices: change },
        })
      }
    }
    return resultIds
  })
  const rows = await selectViews(database)
    .where(and(inArray(orgModel.id, ids), listedModels()))
    .orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.map(toView)
}

/** The live model `id` in this org on a live connection or none, locked for the rest of the transaction, with its connection's provider. */
const findLiveModel = async (tx: QueryableDatabase, id: string) => {
  const [row] = await tx
    .select({ model: orgModel, provider: orgProviderConnection.provider })
    .from(orgModel)
    .leftJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .where(and(eq(orgModel.id, id), listedModels()))
    .for('update', { of: orgModel })
  if (!row) {
    throw modelNotFound()
  }
  return row
}

const auditedFields = ['name', 'model', 'toolUsage', 'enabled', 'visibility'] as const

/**
 * Refuse moving `current` onto a model id its connection already has live: a 409 `ORG_MODEL_TAKEN`.
 * The connection row is locked first, as create locks it, so a concurrent add can't slip in.
 */
const refuseTakenModel = async (tx: QueryableDatabase, connectionId: string, currentId: string, model: string) => {
  await findModelConnection(tx, connectionId, { forUpdate: true })
  const [taken] = await tx
    .select({ id: orgModel.id })
    .from(orgModel)
    .where(
      and(
        eq(orgModel.orgId, getCurrentOrganizationId()),
        eq(orgModel.providerConnectionId, connectionId),
        eq(orgModel.model, model),
        isNull(orgModel.deletedAt),
      ),
    )
  if (taken && taken.id !== currentId) {
    throw modelTaken()
  }
}

/**
 * Rename a model, change its model id, tool use, visibility or prices, or turn it on or off. A change to
 * nothing writes nothing. A Tinfoil model's id can't change (a 422), and prices need a connection (a 422).
 */
export const updateOrgModel = async (
  database: typeof DbType,
  { id, patch, actorId }: { id: string; patch: UpdateOrgModelBody; actorId: string },
): Promise<OrgModelView> => {
  const { prices, ...fields } = patch
  const next = { ...fields, ...(fields.model !== undefined && { model: fields.model.trim() }) }
  await database.transaction(async (tx) => {
    const { model: current, provider } = await findLiveModel(tx, id)
    const changes: Record<string, unknown> = Object.fromEntries(
      auditedFields
        .filter((field) => next[field] !== undefined && next[field] !== current[field])
        .map((field) => [field, { from: current[field], to: next[field] }]),
    )
    const repointed = 'model' in changes
    // A confidential (Tinfoil) model is sealed by its slug, whether or not it has a connection right now.
    if (repointed && (provider === 'tinfoil' || current.isConfidential)) {
      throw orgInvalidRequest()
    }
    const priceModel = next.model ?? current.model
    if (prices && (provider === null || !priceModel)) {
      throw orgInvalidRequest()
    }
    if (repointed && current.providerConnectionId !== null) {
      await refuseTakenModel(tx, current.providerConnectionId, current.id, next.model ?? '')
    }
    // A model on a new upstream id must not run on the old id's prices: send its own, or it needs a stored row.
    if (repointed && !prices && provider && !(await findPrice(tx, { provider, model: priceModel }))) {
      throw priceRequired()
    }
    if (Object.keys(changes).length > 0) {
      await tx
        .update(orgModel)
        // A repointed model's image support was the old model's; it reads as unknown until told again.
        .set(repointed ? { ...next, imageSupport: null } : next)
        .where(and(eq(orgModel.id, id), eq(orgModel.orgId, getCurrentOrganizationId())))
    }
    const priceChange =
      prices && provider && priceModel ? await writePrices(tx, { provider, model: priceModel }, prices) : null
    if (priceChange) {
      changes.prices = priceChange
    }
    if (Object.keys(changes).length === 0) {
      return
    }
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
    const { model: current } = await findLiveModel(tx, id)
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
  if (connection.provider === 'tinfoil') {
    // Tinfoil is reached only through the sealed transport, never with the org's key.
    throw orgInvalidRequest()
  }
  const key = connection.secretId ? await readKeyForUrl(database, connection.secretId, connection.url) : null
  return { provider: connection.provider, url: connection.url, key }
}

/** The models a connection's provider lists, read on the server with its stored key. Changes nothing. */
export const listOrgModelCatalog = async (
  database: QueryableDatabase,
  providerConnectionId: string,
  deps: OrgUpstreamDeps = {},
): Promise<OrgModelCatalogResult> => {
  const connection = await findModelConnection(database, providerConnectionId)
  if (connection.provider === 'tinfoil') {
    const rows = await tinfoilModelRows(database, connection.id)
    return {
      ok: true,
      items: rows.map(({ model, name, imageSupport }) => ({
        id: model,
        ...(name && { name }),
        ...(imageSupport && { supportsImages: imageSupport === 'supported' }),
      })),
    }
  }
  return fetchOrgModelCatalog(await connectionUpstream(database, providerConnectionId), deps)
}

/** The price rows of a connection's provider type, in USD per 1M tokens, for prefilling a model's prices. */
export const listOrgModelPrices = async (
  database: QueryableDatabase,
  providerConnectionId: string,
): Promise<OrgModelPricesResponse> => {
  const { provider } = await findModelConnection(database, providerConnectionId)
  const rows = await database
    .select()
    .from(inferencePrices)
    .where(eq(inferencePrices.provider, provider))
    .orderBy(asc(inferencePrices.model))
  return {
    items: rows.map((row) => ({
      model: row.model,
      ...toPriceView(row.inputNanoUsdPerToken, row.outputNanoUsdPerToken, row.cacheReadNanoUsdPerToken)!,
    })),
  }
}

/** Check a model answers on a connection, with its stored key, and whether it takes tools. Changes nothing. */
export const testOrgModel = async (
  database: QueryableDatabase,
  { providerConnectionId, model }: { providerConnectionId: string; model: string },
  deps: OrgUpstreamDeps = {},
): Promise<OrgModelTestResult> => {
  const connection = await findModelConnection(database, providerConnectionId)
  if (connection.provider === 'tinfoil') {
    // Tinfoil is reached only through the attested transport, as the health probe does.
    const key = connection.secretId ? await readKeyForUrl(database, connection.secretId, connection.url) : null
    const transport = deps.confidentialTransport ?? (await createConfidentialTransport())
    return testOrgModelUpstream(
      { wire: 'openai', url: transport.baseURL, key, sealedFetch: transport.fetch },
      model.trim(),
      deps,
    )
  }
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

/** Who calls: the session's user. An omitted `isAnonymous` reads as signed in. */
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

/** The row a call names: the row id first, then a live row on that upstream id, then a seeded slug. */
const findCalledRow = async (database: QueryableDatabase, { rowId, wire }: { rowId: string | null; wire: string }) => {
  const select = (where: SQL | undefined) =>
    database
      .select({ model: orgModel, connection: callConnectionColumns })
      .from(orgModel)
      .leftJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
      .where(and(eq(orgModel.orgId, getCurrentOrganizationId()), where))
  if (rowId !== null && rowId.length <= maxModelIdLength) {
    const [byId] = await select(eq(orgModel.id, rowId))
    if (byId) {
      return byId
    }
  }
  const [byModel] = await select(and(eq(orgModel.model, wire), isNull(orgModel.deletedAt)))
    .orderBy(desc(eq(orgModel.origin, 'deployment')), asc(orgModel.createdAt), asc(orgModel.id))
    .limit(1)
  if (byModel) {
    return byModel
  }
  const [bySlug] = await select(eq(orgModel.catalogModel, wire)).limit(1)
  return bySlug
}

/**
 * The model a chat call names, as it may run for `user`. `rowId` is the `X-Inference-Model-Id` header, and
 * `wire` the body's `model`: an upstream id, or a seeded slug. The first of these that names a row wins: the
 * row id, a live row whose upstream id is `wire` (seeded before admin, then oldest), a row whose slug is `wire`.
 * The legacy Tinfoil slugs have no row and run on the deployment Tinfoil connection for everyone. Unavailable
 * when the model or its connection is removed or off, the connection is missing, or the model is members-only
 * and the caller is not a member (`isMember` is asked only then). A name that matches nothing is `unknown`,
 * which each route answers as it always has.
 */
export const resolveModelForCall = async (
  database: QueryableDatabase,
  call: { rowId: string | null; wire: string },
  user: ModelCallUser,
  isMember: (userId: string) => Promise<boolean>,
): Promise<ResolvedModel> => {
  const found = await findCalledRow(database, call)
  if (!found) {
    return legacyTinfoilSlugs.has(call.wire) ? legacyTinfoilCall(database, call.wire) : { state: 'unknown' }
  }
  const { model: row } = found
  const connection = found.connection?.id ? usableConnection(found.connection) : null
  if (row.deletedAt !== null || !row.enabled || !row.model || !connection) {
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
