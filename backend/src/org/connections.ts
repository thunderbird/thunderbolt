/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgProviderConnection, orgSecret } from '@/db/schema'
import { auditRefusals } from '@/identity/admin/route-helpers'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import {
  type OrgConnectionConfig,
  type OrgConnectionTestResult,
  isOrgCreatableProvider,
  type OrgCreatableProviderType,
  isOrgDeploymentUrlProvider,
  maskOrgUrlCredentials,
  orgConnectionTakesNoKey,
  orgProviderDefaultUrls,
  type OrgProviderType,
  type OrgSecretView,
} from '@shared/org-connections'
import type { OrgResourceOrigin } from '@shared/org-resources'
import { APIError } from 'better-auth'
import { and, asc, eq, isNull } from 'drizzle-orm'
import {
  refuseBlockedOrgUrl,
  credentialState,
  orgInvalidRequest,
  orgSecretUrlChanged,
  type OrgSecretChange,
  writeOrgSecretChange,
} from './resource-secrets'
import { deleteOrgSecret, orgSecretViewColumns, readOrgSecretForUrl, toJoinedOrgSecretView } from './secrets'
import { type OrgUpstreamDeps, testOrgProviderUpstream } from './upstream'
import { isSameOrgUrl, isStoredOrgUrl, validateOrgUrl } from './url'

/*
 * The org's provider connections, managed by admins. Soft-deleted; a removed connection's key is
 * hard-deleted with it. Only `custom` takes a URL, and every other provider needs a key.
 *
 * A deployment connection, imported from the env at startup, is never removed or renamed. Its key can
 * change, and so can its URL for the providers whose env gave one. Its URL may break the org rules (an
 * imported plain-http URL), so those rules apply only when a save changes it.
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
  createdAt: Date
  updatedAt: Date
}

/** A 409 `ORG_CONNECTION_DEPLOYMENT`: the deployment provides this connection, so it can only be turned off. */
const connectionFromDeployment = () =>
  new APIError('CONFLICT', {
    message: 'The deployment provides this connection; turn it off instead',
    code: 'ORG_CONNECTION_DEPLOYMENT',
  })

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
  ...orgSecretViewColumns,
}

const selectViews = (database: QueryableDatabase) =>
  database
    .select(viewColumns)
    .from(orgProviderConnection)
    .leftJoin(orgSecret, eq(orgSecret.id, orgProviderConnection.secretId))

const toView = ({
  last4,
  keyLength,
  ...row
}: { last4: string | null; keyLength: number | null } & Omit<OrgProviderConnectionView, 'credential'>) => ({
  ...row,
  url: maskOrgUrlCredentials(row.url),
  credential: toJoinedOrgSecretView({ last4, keyLength }),
})

/** The org's live provider connections by name. */
export const listOrgProviderConnections = async (database: QueryableDatabase): Promise<OrgProviderConnectionView[]> => {
  const rows = await selectViews(database)
    .where(and(eq(orgProviderConnection.orgId, getCurrentOrganizationId()), isNull(orgProviderConnection.deletedAt)))
    .orderBy(asc(orgProviderConnection.name), asc(orgProviderConnection.id))
  return rows.map(toView)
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
  return toView(row)
}

/** The URL a provider connection is stored with: the admin's for `custom`, the provider's own otherwise. */
const connectionUrl = (provider: OrgCreatableProviderType, url: string | undefined) => {
  if (provider === 'custom') {
    if (url === undefined) {
      throw orgInvalidRequest()
    }
    return validateOrgUrl(url)
  }
  if (url !== undefined) {
    throw orgInvalidRequest()
  }
  return orgProviderDefaultUrls[provider]
}

export type CreateOrgProviderConnectionInput = {
  provider: string
  name: string
  url?: string
  apiKey?: string
  actorId: string
}

/** Create a connection. Every provider but `custom` needs `apiKey`: a 422 `ORG_SECRET_REQUIRED`. */
export const createOrgProviderConnection = async (
  database: typeof DbType,
  { provider, name, url, apiKey, actorId }: CreateOrgProviderConnectionInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgProviderConnectionView> => {
  if (!isOrgCreatableProvider(provider)) {
    throw orgInvalidRequest()
  }
  const storedUrl = connectionUrl(provider, url)
  if (provider !== 'custom' && apiKey === undefined) {
    throw secretRequired()
  }
  if (provider === 'custom') {
    await refuseBlockedOrgUrl(storedUrl, deps)
  }
  const id = crypto.randomUUID()
  await database.transaction(async (tx) => {
    const secretId = await writeOrgSecretChange(tx, {
      secretId: null,
      change: apiKey === undefined ? { kind: 'keep' } : { kind: 'set', value: apiKey },
      url: storedUrl,
      actorId,
      ownerNotFound: connectionNotFound,
    })
    await tx.insert(orgProviderConnection).values({
      id,
      orgId: getCurrentOrganizationId(),
      provider,
      name,
      url: storedUrl,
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
  apiKey?: string | null
  enabled?: boolean
  actorId: string
}

/**
 * The fields a save may send for this row, checked before any parse or DNS. A connection's provider never changes,
 * so only `custom`, and a deployment connection whose env gave its URL, take a URL. A deployment connection takes
 * no name, and only `custom` and the deployment's Haystack may clear their key.
 */
const refuseUnsupportedFields = (
  row: { provider: OrgProviderType; origin: OrgResourceOrigin },
  { name, url, apiKey }: Pick<UpdateOrgProviderConnectionInput, 'name' | 'url' | 'apiKey'>,
) => {
  if (row.origin === 'admin') {
    if ((url !== undefined || apiKey === null) && row.provider !== 'custom') {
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
 * Rename, toggle, repoint or rekey a connection. Changing the URL without a new key (or, for
 * `custom`, clearing it) is a 409 `ORG_SECRET_URL_CHANGED`, recorded as a denied attempt. A change
 * that changes nothing writes nothing.
 */
export const updateOrgProviderConnection = (
  database: typeof DbType,
  { id, name, url, apiKey, enabled, actorId }: UpdateOrgProviderConnectionInput,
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
      const typedUrl =
        url === undefined || (current.origin === 'deployment' && !sentUrlChanges) ? undefined : validateOrgUrl(url)
      // DNS can be slow, so the blocked-host check runs before the transaction, on the URL as last read.
      if (typedUrl !== undefined && !isSameOrgUrl(typedUrl, current.url)) {
        await refuseBlockedOrgUrl(typedUrl, deps)
      }
      const secretChange: OrgSecretChange =
        apiKey === undefined ? { kind: 'keep' } : apiKey === null ? { kind: 'clear' } : { kind: 'set', value: apiKey }
      await database.transaction(async (tx) => {
        // Every rule runs on the locked row, so a save that commits meanwhile can't slip past them.
        const row = await findConnection(tx, id, { forUpdate: true })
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
      })
      return getOrgProviderConnection(database, id)
    },
  )

/**
 * Soft-delete a connection, and hard-delete its key in the same transaction. A deployment connection is a 409
 * `ORG_CONNECTION_DEPLOYMENT`, recorded as a denied attempt: a removed one is never imported again.
 */
export const deleteOrgProviderConnection = (
  database: typeof DbType,
  { id, actorId }: { id: string; actorId: string },
) =>
  auditRefusals(database, { action: 'org_connection.deleted', actorId, target: { type: 'org_connection', id } }, () =>
    database.transaction(async (tx) => {
      const row = await findConnection(tx, id, { forUpdate: true })
      if (row.origin === 'deployment') {
        throw connectionFromDeployment()
      }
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
    }),
  )

export type TestOrgProviderConnectionInput = {
  provider: string
  url?: string
  apiKey?: string
  connectionId?: string
}

/**
 * Test a deployment connection against its stored URL, with the typed key or the stored one. Only the
 * creatable providers (Anthropic and Fireworks here) have a check; the others are a 422.
 */
const testDeploymentConnection = async (
  database: QueryableDatabase,
  row: typeof orgProviderConnection.$inferSelect,
  { url, apiKey }: { url?: string; apiKey?: string },
  deps: OrgUpstreamDeps,
): Promise<OrgConnectionTestResult> => {
  if (!isOrgCreatableProvider(row.provider) || (url !== undefined && !isOrgDeploymentUrlProvider(row.provider))) {
    throw orgInvalidRequest()
  }
  if (url !== undefined && !isStoredOrgUrl(url, row.url)) {
    const target = validateOrgUrl(url)
    if (apiKey === undefined && row.secretId) {
      throw orgSecretUrlChanged()
    }
    return testOrgProviderUpstream({ provider: row.provider, url: target, key: apiKey ?? null }, deps)
  }
  const key = apiKey ?? (row.secretId ? await readOrgSecretForUrl(database, row.secretId, row.url) : null)
  return testOrgProviderUpstream({ provider: row.provider, url: row.url, key }, deps)
}

/**
 * Test a draft with its typed key, or a saved connection with its stored key. The stored key goes
 * only to the stored URL: a different `url` with no typed key is a 409 `ORG_SECRET_URL_CHANGED`.
 * Changes nothing, so nothing is audited.
 */
export const testOrgProviderConnection = async (
  database: QueryableDatabase,
  { provider, url, apiKey, connectionId }: TestOrgProviderConnectionInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgConnectionTestResult> => {
  const saved = connectionId ? await findConnection(database, connectionId) : null
  if (saved?.origin === 'deployment') {
    return testDeploymentConnection(database, saved, { url, apiKey }, deps)
  }
  if (!saved || apiKey !== undefined) {
    if (!isOrgCreatableProvider(provider)) {
      throw orgInvalidRequest()
    }
    return testOrgProviderUpstream({ provider, url: connectionUrl(provider, url), key: apiKey ?? null }, deps)
  }
  if (!isOrgCreatableProvider(saved.provider)) {
    throw orgInvalidRequest()
  }
  const target = url === undefined ? saved.url : validateOrgUrl(url)
  if (!saved.secretId) {
    return testOrgProviderUpstream({ provider: saved.provider, url: target, key: null }, deps)
  }
  if (!isSameOrgUrl(target, saved.url)) {
    throw orgSecretUrlChanged()
  }
  const key = await readOrgSecretForUrl(database, saved.secretId, saved.url)
  return testOrgProviderUpstream({ provider: saved.provider, url: saved.url, key }, deps)
}
