/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { getSettings } from '@/config/settings'
import { orgAgent, orgModel, orgProviderConnection, orgSecret } from '@/db/schema'
import { auditRefusals } from '@/identity/admin/route-helpers'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { managedAgentModels } from '@/inference/managed-models'
import {
  type OrgConnectionConfig,
  type OrgConnectionStopFeature,
  type OrgConnectionStops,
  type OrgConnectionTestResult,
  isOrgCreatableProvider,
  isOrgAdminCreatableProvider,
  type OrgAdminCreatableProviderType,
  isOrgDeploymentUrlProvider,
  maskOrgUrlCredentials,
  orgConnectionTakesNoKey,
  orgProviderDefaultUrls,
  orgProviderTypes,
  type OrgProviderType,
  type OrgSecretView,
  type RemovedOrgConnection,
} from '@shared/org-connections'
import type { OrgResourceOrigin } from '@shared/org-resources'
import { APIError } from 'better-auth'
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm'
import {
  refuseBlockedOrgUrl,
  credentialState,
  orgInvalidRequest,
  orgSecretUrlChanged,
  readOrgSecretForUrlOrConflict,
  type OrgSecretChange,
  writeOrgSecretChange,
} from './resource-secrets'
import { deleteOrgSecret, toOrgSecretView } from './secrets'
import { type OrgUpstreamDeps, orgProviderUrlRules, testOrgProviderUpstream } from './upstream'
import { isSameOrgUrl, isStoredOrgUrl, validateOrgUrl } from './url'

/*
 * The org's provider connections, managed by admins. Soft-deleted; a removed connection's key is
 * hard-deleted with it. Custom and pipeline connections take a URL and an optional key.
 *
 * A deployment connection, imported from the env at startup, is removed like any other but never renamed. Its
 * key can change, and so can its URL for the providers whose env gave one. Its URL may break the org rules (an
 * imported plain-http URL), so those rules apply only when a save changes it. A removed connection is never
 * imported again: adding it back, with the same provider and URL, restores the row, so its id and everything
 * pointing at it come back with it.
 */

export type OrgProviderConnectionView = {
  id: string
  provider: OrgProviderType
  name: string
  url: string
  origin: OrgResourceOrigin
  enabled: boolean
  credential: OrgSecretView
  config: OrgConnectionConfig[OrgProviderType]
  stops: OrgConnectionStops
  createdAt: Date
  updatedAt: Date
}

/** A 422 `ORG_SECRET_REQUIRED`. */
const secretRequired = () =>
  new APIError('UNPROCESSABLE_ENTITY', { message: 'This provider needs a key', code: 'ORG_SECRET_REQUIRED' })

/** A 404 `ORG_CONNECTION_NOT_FOUND`. */
export const connectionNotFound = () =>
  new APIError('NOT_FOUND', { message: 'Connection not found', code: 'ORG_CONNECTION_NOT_FOUND' })

const liveConnection = (id: string) =>
  and(
    eq(orgProviderConnection.id, id),
    eq(orgProviderConnection.orgId, getCurrentOrganizationId()),
    isNull(orgProviderConnection.deletedAt),
  )

/** A live connection, or a 404. In a transaction, `forUpdate` locks the row until it ends. */
export const findConnection = async (database: QueryableDatabase, id: string, { forUpdate = false } = {}) => {
  const query = database.select().from(orgProviderConnection).where(liveConnection(id))
  const [row] = forUpdate ? await query.for('update') : await query
  if (!row) {
    throw connectionNotFound()
  }
  return row
}

const viewColumns = {
  id: orgProviderConnection.id,
  provider: orgProviderConnection.provider,
  name: orgProviderConnection.name,
  url: orgProviderConnection.url,
  origin: orgProviderConnection.origin,
  enabled: orgProviderConnection.enabled,
  config: orgProviderConnection.config,
  createdAt: orgProviderConnection.createdAt,
  updatedAt: orgProviderConnection.updatedAt,
  last4: orgSecret.last4,
}

const selectViews = (database: QueryableDatabase) =>
  database
    .select(viewColumns)
    .from(orgProviderConnection)
    .leftJoin(orgSecret, eq(orgSecret.id, orgProviderConnection.secretId))

/** The backend features that run on the deployment connection of `provider`, as far as the deployment has them on. */
const stoppedFeatures = (provider: OrgProviderType): OrgConnectionStopFeature[] => {
  const { agentEnabled, agentModel } = getSettings()
  const hostedAgent = agentEnabled && managedAgentModels.get(agentModel)?.provider === provider
  const features: Partial<Record<OrgProviderType, OrgConnectionStopFeature>> = {
    tinfoil: 'voice',
    exa: 'webSearch',
  }
  const own = features[provider]
  return [...(hostedAgent ? ['hostedAgent' as const] : []), ...(own ? [own] : [])]
}

type ViewRow = { last4: string | null } & Omit<OrgProviderConnectionView, 'credential' | 'stops'>

/** The views of `rows`, each with what stops when it is removed: its features, models and agents. */
const toViews = async (database: QueryableDatabase, rows: ViewRow[]): Promise<OrgProviderConnectionView[]> => {
  if (rows.length === 0) {
    return []
  }
  const ids = rows.map((row) => row.id)
  const agents = await database
    .select({ connectionId: orgAgent.providerConnectionId, name: orgAgent.name })
    .from(orgAgent)
    .where(
      and(
        eq(orgAgent.orgId, getCurrentOrganizationId()),
        eq(orgAgent.origin, 'admin'),
        isNull(orgAgent.deletedAt),
        inArray(orgAgent.providerConnectionId, ids),
      ),
    )
    .orderBy(asc(orgAgent.name))
  const models = await database
    .select({ connectionId: orgModel.providerConnectionId, name: orgModel.name })
    .from(orgModel)
    .where(
      and(
        eq(orgModel.orgId, getCurrentOrganizationId()),
        isNull(orgModel.deletedAt),
        inArray(orgModel.providerConnectionId, ids),
      ),
    )
    .orderBy(asc(orgModel.name), asc(orgModel.id))
  return rows.map(({ last4, ...row }) => ({
    ...row,
    url: maskOrgUrlCredentials(row.url),
    credential: toOrgSecretView(last4 === null ? null : { last4 }),
    stops: {
      features: row.origin === 'deployment' ? stoppedFeatures(row.provider) : [],
      agents: agents.filter(({ connectionId }) => connectionId === row.id).map(({ name }) => name),
      models: models.flatMap(({ connectionId, name }) => (connectionId === row.id && name ? [name] : [])),
    },
  }))
}

/** The org's live provider connections by name. */
export const listOrgProviderConnections = async (database: QueryableDatabase): Promise<OrgProviderConnectionView[]> => {
  const rows = await selectViews(database)
    .where(and(eq(orgProviderConnection.orgId, getCurrentOrganizationId()), isNull(orgProviderConnection.deletedAt)))
    .orderBy(asc(orgProviderConnection.name), asc(orgProviderConnection.id))
  return toViews(database, rows)
}

/** The removed deployment connections, the latest removal first, for the admin to add back. */
export const listRemovedOrgConnections = async (database: QueryableDatabase): Promise<RemovedOrgConnection[]> => {
  const rows = await database
    .select({
      id: orgProviderConnection.id,
      provider: orgProviderConnection.provider,
      name: orgProviderConnection.name,
      url: orgProviderConnection.url,
    })
    .from(orgProviderConnection)
    .where(
      and(
        eq(orgProviderConnection.orgId, getCurrentOrganizationId()),
        eq(orgProviderConnection.origin, 'deployment'),
        ne(orgProviderConnection.provider, 'haystack'),
        isNotNull(orgProviderConnection.deletedAt),
      ),
    )
    .orderBy(desc(orgProviderConnection.deletedAt), asc(orgProviderConnection.id))
  return rows.map((row) => ({ ...row, url: maskOrgUrlCredentials(row.url) }))
}

/** One live provider connection, or a 404 `ORG_CONNECTION_NOT_FOUND`. */
export const getOrgProviderConnection = async (
  database: QueryableDatabase,
  id: string,
): Promise<OrgProviderConnectionView> => {
  const [row] = await selectViews(database).where(liveConnection(id))
  if (!row) {
    throw connectionNotFound()
  }
  const [view] = await toViews(database, [row])
  return view
}

/** Custom endpoints and pipeline workspaces have no fixed URL, so the admin always gives one. */
const takesAdminUrl = (provider: OrgProviderType) => provider === 'custom' || provider === 'haystack'

/** The strict URL rules: https only, and the SSRF guard's public addresses only. */
const strictUrlRules = { format: {}, pin: {} }

/**
 * The URL rules for a connection's saved URL: a model provider may sit on the organization's network over plain
 * http (see `orgProviderUrlRules`), while Haystack, which calls through the strict guard, keeps https and
 * public addresses only.
 */
const urlRulesFor = (provider: OrgProviderType) => (provider === 'haystack' ? strictUrlRules : orgProviderUrlRules())

/** A connection's URL as saved, checked by its provider's rules (see `urlRulesFor`). */
const validateConnectionUrl = (provider: OrgProviderType, url: string) =>
  validateOrgUrl(url, urlRulesFor(provider).format)

/**
 * The URL a connection of `provider` is looked up or stored with: the admin's for custom and pipeline connections, the
 * provider's own for the other creatable ones unless the admin sends one, and none for the rest unless sent.
 */
const requestedUrl = (provider: OrgProviderType, url: string | undefined) => {
  if (takesAdminUrl(provider)) {
    if (url === undefined) {
      throw orgInvalidRequest()
    }
    return validateConnectionUrl(provider, url)
  }
  if (url !== undefined) {
    return url
  }
  return isOrgCreatableProvider(provider) ? orgProviderDefaultUrls[provider] : undefined
}

/**
 * The URL a draft test runs against: the admin's for custom and pipeline connections, the provider's own otherwise.
 * The admin's URL follows the same rules as a saved one (see `urlRulesFor`), so the form can test a model server on
 * the organization's network before it is saved.
 */
const connectionUrl = (provider: OrgAdminCreatableProviderType, url: string | undefined) => {
  if (takesAdminUrl(provider)) {
    if (url === undefined) {
      throw orgInvalidRequest()
    }
    return validateConnectionUrl(provider, url)
  }
  if (url !== undefined) {
    throw orgInvalidRequest()
  }
  return orgProviderDefaultUrls[provider]
}

/** Whether `provider` is one the API knows, creatable or not. */
const isOrgProviderType = (provider: string): provider is OrgProviderType =>
  (orgProviderTypes as readonly string[]).includes(provider)

export type CreateOrgProviderConnectionInput = {
  provider: string
  name: string
  url?: string
  apiKey?: string
  /** A removed connection to restore by id, for a deployment URL the list shows masked. */
  restoreId?: string
  actorId: string
}

/**
 * Restore the connection removed latest with this provider and stored URL, or the one with `restoreId`, if there is
 * one: it is switched on and
 * given the typed key, bound to its URL. It keeps its id, origin and config, so everything pointing at it works
 * again. An admin connection takes the typed name; a deployment one keeps its own. Returns its id, or null.
 */
const restoreRemovedConnection = (
  database: typeof DbType,
  {
    provider,
    name,
    url,
    apiKey,
    restoreId,
    actorId,
  }: { provider: OrgProviderType; name: string; url?: string; apiKey?: string; restoreId?: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const removed = await tx
      .select()
      .from(orgProviderConnection)
      .where(
        and(
          eq(orgProviderConnection.orgId, getCurrentOrganizationId()),
          eq(orgProviderConnection.provider, provider),
          provider === 'haystack' ? eq(orgProviderConnection.origin, 'admin') : undefined,
          isNotNull(orgProviderConnection.deletedAt),
        ),
      )
      .orderBy(desc(orgProviderConnection.deletedAt), asc(orgProviderConnection.id))
      .for('update')
    const row = removed.find((candidate) =>
      restoreId === undefined ? url !== undefined && isStoredOrgUrl(url, candidate.url) : candidate.id === restoreId,
    )
    if (!row) {
      return null
    }
    if (apiKey === undefined && !orgConnectionTakesNoKey(row)) {
      throw secretRequired()
    }
    const secretId = await writeOrgSecretChange(tx, {
      secretId: null,
      change: apiKey === undefined ? { kind: 'keep' } : { kind: 'set', value: apiKey },
      url: row.url,
      skipsUrlRules: row.origin === 'deployment',
      urlOptions: urlRulesFor(row.provider).format,
      actorId,
      ownerNotFound: connectionNotFound,
    })
    const restoredName = row.origin === 'admin' ? name : row.name
    await tx
      .update(orgProviderConnection)
      .set({ deletedAt: null, enabled: true, secretId, name: restoredName })
      .where(eq(orgProviderConnection.id, row.id))
    await insertAuditEvent(tx, {
      action: 'org_connection.restored',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_connection', id: row.id },
      metadata: { name: restoredName, provider, credential: credentialState(secretId) },
    })
    return row.id
  })

/**
 * Add a connection. A removed connection with the same provider and URL, or the one named by `restoreId`, is restored
 * instead (see `restoreRemovedConnection`; an unknown `restoreId` is a 404); that is the only way to add back Tinfoil,
 * Exa or a fixed-URL provider's own URL. Otherwise only the admin-creatable providers are accepted, custom and pipeline
 * connections need a URL and take an optional key, and every other provider needs `apiKey` (a 422 `ORG_SECRET_REQUIRED`) and
 * takes no URL.
 */
export const createOrgProviderConnection = async (
  database: typeof DbType,
  { provider, name, url, apiKey, restoreId, actorId }: CreateOrgProviderConnectionInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgProviderConnectionView> => {
  if (!isOrgProviderType(provider)) {
    throw orgInvalidRequest()
  }
  if (restoreId !== undefined) {
    const restoredId = await restoreRemovedConnection(database, { provider, name, apiKey, restoreId, actorId })
    if (!restoredId) {
      throw connectionNotFound()
    }
    return getOrgProviderConnection(database, restoredId)
  }
  const target = requestedUrl(provider, url)
  if (takesAdminUrl(provider) && target !== undefined) {
    await refuseBlockedOrgUrl(target, deps, urlRulesFor(provider).pin)
  }
  const restoredId =
    target === undefined
      ? null
      : await restoreRemovedConnection(database, { provider, name, url: target, apiKey, actorId })
  if (restoredId) {
    return getOrgProviderConnection(database, restoredId)
  }
  if (
    !isOrgAdminCreatableProvider(provider) ||
    target === undefined ||
    (!takesAdminUrl(provider) && url !== undefined)
  ) {
    throw orgInvalidRequest()
  }
  if (!orgConnectionTakesNoKey({ provider }) && apiKey === undefined) {
    throw secretRequired()
  }
  const id = crypto.randomUUID()
  await database.transaction(async (tx) => {
    const secretId = await writeOrgSecretChange(tx, {
      secretId: null,
      change: apiKey === undefined ? { kind: 'keep' } : { kind: 'set', value: apiKey },
      url: target,
      urlOptions: urlRulesFor(provider).format,
      actorId,
      ownerNotFound: connectionNotFound,
    })
    await tx.insert(orgProviderConnection).values({
      id,
      orgId: getCurrentOrganizationId(),
      provider,
      name,
      url: target,
      secretId,
      createdBy: actorId,
    })
    await insertAuditEvent(tx, {
      action: 'org_connection.created',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_connection', id },
      metadata: { name, provider, credential: credentialState(secretId) },
    })
  })
  return getOrgProviderConnection(database, id)
}

export type UpdateOrgProviderConnectionInput = {
  id: string
  name?: string
  url?: string
  /** The URL the admin saw; a new key is refused if the stored URL no longer matches it. */
  expectedUrl?: string
  apiKey?: string | null
  enabled?: boolean
  actorId: string
}

/**
 * The fields a save may send for this row, checked before any parse or DNS. A connection's provider never changes,
 * so only custom and pipeline connections, and a deployment connection whose env gave its URL, take a URL. A deployment
 * connection takes no name, and only custom and pipeline connections may clear their key.
 */
const refuseUnsupportedFields = (
  row: { provider: OrgProviderType; origin: OrgResourceOrigin },
  { name, url, apiKey }: Pick<UpdateOrgProviderConnectionInput, 'name' | 'url' | 'apiKey'>,
) => {
  if (row.origin === 'admin') {
    if ((url !== undefined || apiKey === null) && !orgConnectionTakesNoKey(row)) {
      throw orgInvalidRequest()
    }
    return
  }
  if (name !== undefined || (url !== undefined && !isOrgDeploymentUrlProvider(row.provider))) {
    throw orgInvalidRequest()
  }
  if (apiKey === null && !orgConnectionTakesNoKey(row)) {
    throw secretRequired()
  }
}

/**
 * Whether `expectedUrl`, the URL as the admin API showed it, still names the stored URL. An imported URL may fail the
 * rules or come back masked, so it matches as it was shown.
 */
const isShownOrgUrl = (expectedUrl: string, storedUrl: string) =>
  isStoredOrgUrl(expectedUrl, storedUrl) || expectedUrl === maskOrgUrlCredentials(storedUrl)

/**
 * Turn off every live model on a connection that is being turned off, each audited like any model edit. Turning
 * the connection back on leaves them off: the admin turns each model on again.
 */
const turnOffConnectionModels = async (tx: QueryableDatabase, connectionId: string, actorId: string) => {
  const turnedOff = await tx
    .update(orgModel)
    .set({ enabled: false })
    .where(
      and(
        eq(orgModel.orgId, getCurrentOrganizationId()),
        eq(orgModel.providerConnectionId, connectionId),
        eq(orgModel.enabled, true),
        isNull(orgModel.deletedAt),
      ),
    )
    .returning()
  for (const { id } of turnedOff) {
    await insertAuditEvent(tx, {
      action: 'org_model.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_model', id },
      changes: { enabled: { from: true, to: false } },
    })
  }
}

/**
 * Rename, toggle, repoint or rekey a connection. Changing the URL without a new key (or, for
 * custom and pipeline connections, clearing it) is a 409 `ORG_SECRET_URL_CHANGED`, recorded as a denied attempt. A change
 * that changes nothing writes nothing.
 */
export const updateOrgProviderConnection = (
  database: typeof DbType,
  { id, name, url, expectedUrl, apiKey, enabled, actorId }: UpdateOrgProviderConnectionInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgProviderConnectionView> =>
  auditRefusals(
    database,
    { action: 'org_connection.updated', actorId, target: { type: 'org_connection', id } },
    async () => {
      const current = await findConnection(database, id)
      refuseUnsupportedFields(current, { name, url, apiKey })
      // A deployment URL sent unchanged is never checked: it may be an imported one the rules refuse.
      const sentUrlChanges = url !== undefined && !isStoredOrgUrl(url, current.url)
      // Haystack's pipeline calls go through the strict guard, so its URL keeps the strict rules.
      const urlRules = urlRulesFor(current.provider)
      const typedUrl =
        url === undefined || (current.origin === 'deployment' && !sentUrlChanges)
          ? undefined
          : validateOrgUrl(url, urlRules.format)
      // DNS can be slow, so the blocked-host check runs before the transaction, on the URL as last read.
      if (typedUrl !== undefined && !isSameOrgUrl(typedUrl, current.url)) {
        await refuseBlockedOrgUrl(typedUrl, deps, urlRules.pin)
      }
      const secretChange: OrgSecretChange =
        apiKey === undefined ? { kind: 'keep' } : apiKey === null ? { kind: 'clear' } : { kind: 'set', value: apiKey }
      await database.transaction(async (tx) => {
        // Every rule runs on the locked row, so a save that commits meanwhile can't slip past them.
        const row = await findConnection(tx, id, { forUpdate: true })
        if (apiKey && expectedUrl !== undefined && !isShownOrgUrl(expectedUrl, row.url)) {
          throw orgSecretUrlChanged()
        }
        const nextUrl = typedUrl ?? row.url
        const urlChanged = !isStoredOrgUrl(nextUrl, row.url)
        if (urlChanged && row.secretId && apiKey === undefined) {
          throw orgSecretUrlChanged()
        }
        const secretId = await writeOrgSecretChange(tx, {
          secretId: row.secretId,
          change: secretChange,
          url: urlChanged ? nextUrl : row.url,
          // A key kept on a deployment connection's stored URL binds to it as it is.
          skipsUrlRules: row.origin === 'deployment' && !urlChanged,
          urlOptions: urlRules.format,
          actorId,
          ownerNotFound: connectionNotFound,
        })
        const credentialChanged =
          secretChange.kind === 'set' || (secretChange.kind === 'clear' && row.secretId !== null)
        const changes = {
          ...(name !== undefined && name !== row.name ? { name: { from: row.name, to: name } } : {}),
          ...(urlChanged ? { url: { from: maskOrgUrlCredentials(row.url), to: nextUrl } } : {}),
          ...(enabled !== undefined && enabled !== row.enabled ? { enabled: { from: row.enabled, to: enabled } } : {}),
          ...(credentialChanged
            ? { credential: { from: credentialState(row.secretId), to: credentialState(secretId) } }
            : {}),
        }
        if (Object.keys(changes).length === 0) {
          return
        }
        await tx
          .update(orgProviderConnection)
          .set({
            name: name ?? row.name,
            url: urlChanged ? nextUrl : row.url,
            enabled: enabled ?? row.enabled,
            secretId,
          })
          .where(liveConnection(id))
        await insertAuditEvent(tx, {
          action: 'org_connection.updated',
          outcome: 'success',
          actor: { type: 'user', id: actorId },
          target: { type: 'org_connection', id },
          changes,
        })
        if (changes.enabled?.to === false) {
          await turnOffConnectionModels(tx, id, actorId)
        }
      })
      return getOrgProviderConnection(database, id)
    },
  )

/**
 * Soft-delete a connection, and hard-delete its key in the same transaction. A deployment connection goes the same
 * way and is never imported again; adding it back restores the row.
 */
export const deleteOrgProviderConnection = (
  database: typeof DbType,
  { id, actorId }: { id: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const row = await findConnection(tx, id, { forUpdate: true })
    await tx.update(orgProviderConnection).set({ deletedAt: new Date(), secretId: null }).where(liveConnection(id))
    if (row.secretId) {
      await deleteOrgSecret(tx, row.secretId)
    }
    await insertAuditEvent(tx, {
      action: 'org_connection.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_connection', id },
      metadata: { name: row.name },
    })
  })

export type TestOrgProviderConnectionInput = {
  provider: string
  url?: string
  expectedUrl?: string
  apiKey?: string
  connectionId?: string
}

/**
 * Test a deployment connection against its stored URL, with the typed key or the stored one. A typed key
 * goes to the stored URL only while it is the one the admin saw (`expectedUrl`), as a save checks. Only the
 * creatable providers (Anthropic and Fireworks here) have a check; the others are a 422.
 */
const testDeploymentConnection = async (
  database: QueryableDatabase,
  row: typeof orgProviderConnection.$inferSelect,
  { url, expectedUrl, apiKey }: { url?: string; expectedUrl?: string; apiKey?: string },
  deps: OrgUpstreamDeps,
): Promise<OrgConnectionTestResult> => {
  if (!isOrgCreatableProvider(row.provider) || (url !== undefined && !isOrgDeploymentUrlProvider(row.provider))) {
    throw orgInvalidRequest()
  }
  if (apiKey && expectedUrl !== undefined && !isShownOrgUrl(expectedUrl, row.url)) {
    throw orgSecretUrlChanged()
  }
  const rules = orgProviderUrlRules()
  if (url !== undefined && !isStoredOrgUrl(url, row.url)) {
    const target = validateOrgUrl(url, rules.format)
    if (apiKey === undefined && row.secretId) {
      throw orgSecretUrlChanged()
    }
    return testOrgProviderUpstream({ provider: row.provider, url: target, key: apiKey ?? null }, deps, rules.pin)
  }
  const key = apiKey ?? (row.secretId ? await readOrgSecretForUrlOrConflict(database, row.secretId, row.url) : null)
  return testOrgProviderUpstream({ provider: row.provider, url: row.url, key }, deps, rules.pin)
}

/**
 * Test a draft with its typed key, or a saved connection with its stored key. The stored key goes
 * only to the stored URL: a different `url` with no typed key is a 409 `ORG_SECRET_URL_CHANGED`.
 * Changes nothing, so nothing is audited.
 */
export const testOrgProviderConnection = async (
  database: QueryableDatabase,
  { provider, url, expectedUrl, apiKey, connectionId }: TestOrgProviderConnectionInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgConnectionTestResult> => {
  const saved = connectionId ? await findConnection(database, connectionId) : null
  if (saved?.origin === 'deployment') {
    return testDeploymentConnection(database, saved, { url, expectedUrl, apiKey }, deps)
  }
  if (!saved || apiKey !== undefined) {
    // A saved URL passed its own provider's rules, so it never stands in for another provider's.
    if (!isOrgAdminCreatableProvider(provider) || (saved && saved.provider !== provider)) {
      throw orgInvalidRequest()
    }
    const isSavedUrl = saved && url !== undefined && isStoredOrgUrl(url, saved.url)
    const target = isSavedUrl ? saved.url : connectionUrl(provider, url)
    return testOrgProviderUpstream({ provider, url: target, key: apiKey ?? null }, deps, urlRulesFor(provider).pin)
  }
  if (!isOrgAdminCreatableProvider(saved.provider)) {
    throw orgInvalidRequest()
  }
  const isSavedUrl = url === undefined || isStoredOrgUrl(url, saved.url)
  const rules = urlRulesFor(saved.provider)
  const target = isSavedUrl ? saved.url : validateOrgUrl(url, rules.format)
  const pinOptions = rules.pin
  if (!saved.secretId) {
    return testOrgProviderUpstream({ provider: saved.provider, url: target, key: null }, deps, pinOptions)
  }
  if (!isSavedUrl) {
    throw orgSecretUrlChanged()
  }
  const key = await readOrgSecretForUrlOrConflict(database, saved.secretId, saved.url)
  return testOrgProviderUpstream({ provider: saved.provider, url: saved.url, key }, deps, pinOptions)
}
