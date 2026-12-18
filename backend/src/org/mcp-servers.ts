/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgMcpServer, orgSecret } from '@/db/schema'
import { auditRefusals } from '@/identity/admin/route-helpers'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type {
  MemberOrgMcpServer,
  OrgMcpServerTestResult,
  OrgMcpServerType,
  OrgSecretView,
} from '@shared/org-connections'
import { APIError } from 'better-auth'
import { and, asc, eq, isNull } from 'drizzle-orm'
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
import { type OrgUpstreamDeps, testOrgMcpUpstream } from './upstream'
import { isSameOrgUrl, validateOrgUrl } from './url'

/*
 * The org's MCP servers, managed by admins and open to every member. Soft-deleted; a removed
 * server's key is hard-deleted with it. Only an HTTP server takes a key: an SSE server posts to an
 * endpoint it advertises, which a key bound to one URL can't follow.
 */

export type OrgMcpServerView = {
  id: string
  name: string
  type: OrgMcpServerType
  url: string
  enabled: boolean
  credential: OrgSecretView
  createdAt: Date
  updatedAt: Date
}

const serverNotFound = () =>
  new APIError('NOT_FOUND', { message: 'MCP server not found', code: 'ORG_MCP_SERVER_NOT_FOUND' })

const liveServer = (id: string) =>
  and(eq(orgMcpServer.id, id), eq(orgMcpServer.orgId, getCurrentOrganizationId()), isNull(orgMcpServer.deletedAt))

/**
 * A live server of the current org, or a 404 `ORG_MCP_SERVER_NOT_FOUND`. In a transaction,
 * `forUpdate` locks the row until it ends.
 */
export const findOrgMcpServer = async (database: QueryableDatabase, id: string, { forUpdate = false } = {}) => {
  const query = database.select().from(orgMcpServer).where(liveServer(id))
  const [row] = forUpdate ? await query.for('update') : await query
  if (!row) {
    throw serverNotFound()
  }
  return row
}

const selectViews = (database: QueryableDatabase) =>
  database
    .select({
      id: orgMcpServer.id,
      name: orgMcpServer.name,
      type: orgMcpServer.type,
      url: orgMcpServer.url,
      enabled: orgMcpServer.enabled,
      createdAt: orgMcpServer.createdAt,
      updatedAt: orgMcpServer.updatedAt,
      last4: orgSecret.last4,
    })
    .from(orgMcpServer)
    .leftJoin(orgSecret, eq(orgSecret.id, orgMcpServer.secretId))

const toView = ({ last4, ...row }: { last4: string | null } & Omit<OrgMcpServerView, 'credential'>) => ({
  ...row,
  credential: toOrgSecretView(last4 === null ? null : { last4 }),
})

/** The org's live MCP servers by name. */
export const listOrgMcpServers = async (database: QueryableDatabase): Promise<OrgMcpServerView[]> => {
  const rows = await selectViews(database)
    .where(and(eq(orgMcpServer.orgId, getCurrentOrganizationId()), isNull(orgMcpServer.deletedAt)))
    .orderBy(asc(orgMcpServer.name), asc(orgMcpServer.id))
  return rows.map(toView)
}

/** One live MCP server, or a 404 `ORG_MCP_SERVER_NOT_FOUND`. */
export const getOrgMcpServer = async (database: QueryableDatabase, id: string): Promise<OrgMcpServerView> => {
  const [row] = await selectViews(database).where(liveServer(id))
  if (!row) {
    throw serverNotFound()
  }
  return toView(row)
}

/**
 * The org MCP servers the member may use: every enabled, live one, by name. They are open to every
 * member. `viaProxy` says the server has a key, which only the proxy adds.
 */
export const listMemberMcpServers = async (database: QueryableDatabase): Promise<MemberOrgMcpServer[]> => {
  const rows = await database
    .select({
      id: orgMcpServer.id,
      name: orgMcpServer.name,
      type: orgMcpServer.type,
      url: orgMcpServer.url,
      secretId: orgMcpServer.secretId,
    })
    .from(orgMcpServer)
    .where(
      and(
        eq(orgMcpServer.orgId, getCurrentOrganizationId()),
        eq(orgMcpServer.enabled, true),
        isNull(orgMcpServer.deletedAt),
      ),
    )
    .orderBy(asc(orgMcpServer.name), asc(orgMcpServer.id))
  return rows.map(({ secretId, ...row }) => ({ ...row, viaProxy: secretId !== null }))
}

/** An SSE server with a key: a 422 `ORG_INVALID_REQUEST`, checked on what a save would leave. */
const refuseKeyedSse = (type: OrgMcpServerType, hasKey: boolean) => {
  if (type === 'sse' && hasKey) {
    throw orgInvalidRequest()
  }
}

export type CreateOrgMcpServerInput = {
  name: string
  type: OrgMcpServerType
  url: string
  token?: string
  actorId: string
}

/** Create an MCP server, with an optional key for an HTTP one. */
export const createOrgMcpServer = async (
  database: typeof DbType,
  { name, type, url, token, actorId }: CreateOrgMcpServerInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgMcpServerView> => {
  refuseKeyedSse(type, token !== undefined)
  const storedUrl = validateOrgUrl(url)
  await refuseBlockedOrgUrl(storedUrl, deps)
  const id = crypto.randomUUID()
  await database.transaction(async (tx) => {
    const secretId = await writeOrgSecretChange(tx, {
      secretId: null,
      change: token === undefined ? { kind: 'keep' } : { kind: 'set', value: token },
      url: storedUrl,
      actorId,
      ownerNotFound: serverNotFound,
    })
    await tx
      .insert(orgMcpServer)
      .values({ id, orgId: getCurrentOrganizationId(), name, type, url: storedUrl, secretId, createdBy: actorId })
    await insertAuditEvent(tx, {
      action: 'org_mcp_server.created',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_mcp_server', id },
      metadata: { name, type, credential: credentialState(secretId) },
    })
  })
  return getOrgMcpServer(database, id)
}

export type UpdateOrgMcpServerInput = {
  id: string
  name?: string
  type?: OrgMcpServerType
  url?: string
  /** The URL the admin saw; a new key is refused if the stored URL no longer matches it. */
  expectedUrl?: string
  token?: string | null
  enabled?: boolean
  actorId: string
}

/**
 * Rename, toggle, repoint or rekey an MCP server. Changing the URL without a new key or the clear is
 * a 409 `ORG_SECRET_URL_CHANGED`, recorded as a denied attempt; a change that would leave an SSE
 * server with a key is a 422. A change that changes nothing writes nothing.
 */
export const updateOrgMcpServer = (
  database: typeof DbType,
  { id, name, type, url, expectedUrl, token, enabled, actorId }: UpdateOrgMcpServerInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgMcpServerView> =>
  auditRefusals(
    database,
    { action: 'org_mcp_server.updated', actorId, target: { type: 'org_mcp_server', id } },
    async () => {
      const typedUrl = url === undefined ? undefined : validateOrgUrl(url)
      // DNS can be slow, so the blocked-host check runs before the transaction, on the URL as last read.
      const current = await findOrgMcpServer(database, id)
      if (typedUrl !== undefined && !isSameOrgUrl(typedUrl, current.url)) {
        await refuseBlockedOrgUrl(typedUrl, deps)
      }
      const secretChange: OrgSecretChange =
        token === undefined ? { kind: 'keep' } : token === null ? { kind: 'clear' } : { kind: 'set', value: token }
      await database.transaction(async (tx) => {
        // Every rule runs on the locked row, so a save that commits meanwhile can't slip past them.
        const row = await findOrgMcpServer(tx, id, { forUpdate: true })
        if (token && expectedUrl !== undefined && !isSameOrgUrl(validateOrgUrl(expectedUrl), row.url)) {
          throw orgSecretUrlChanged()
        }
        const nextUrl = typedUrl ?? row.url
        const urlChanged = !isSameOrgUrl(nextUrl, row.url)
        if (urlChanged && row.secretId && token === undefined) {
          throw orgSecretUrlChanged()
        }
        const nextType = type ?? row.type
        refuseKeyedSse(nextType, token === undefined ? row.secretId !== null : token !== null)
        const secretId = await writeOrgSecretChange(tx, {
          secretId: row.secretId,
          change: secretChange,
          url: urlChanged ? nextUrl : row.url,
          actorId,
          ownerNotFound: serverNotFound,
        })
        const credentialChanged =
          secretChange.kind === 'set' || (secretChange.kind === 'clear' && row.secretId !== null)
        const changes = {
          ...(name !== undefined && name !== row.name ? { name: { from: row.name, to: name } } : {}),
          ...(nextType !== row.type ? { type: { from: row.type, to: nextType } } : {}),
          ...(urlChanged ? { url: { from: row.url, to: nextUrl } } : {}),
          ...(enabled !== undefined && enabled !== row.enabled ? { enabled: { from: row.enabled, to: enabled } } : {}),
          ...(credentialChanged
            ? { credential: { from: credentialState(row.secretId), to: credentialState(secretId) } }
            : {}),
        }
        if (Object.keys(changes).length === 0) {
          return
        }
        await tx
          .update(orgMcpServer)
          .set({
            name: name ?? row.name,
            type: nextType,
            url: urlChanged ? nextUrl : row.url,
            enabled: enabled ?? row.enabled,
            secretId,
          })
          .where(liveServer(id))
        await insertAuditEvent(tx, {
          action: 'org_mcp_server.updated',
          outcome: 'success',
          actor: { type: 'user', id: actorId },
          target: { type: 'org_mcp_server', id },
          changes,
        })
      })
      return getOrgMcpServer(database, id)
    },
  )

/** Soft-delete an MCP server, and hard-delete its key in the same transaction. */
export const deleteOrgMcpServer = async (database: typeof DbType, { id, actorId }: { id: string; actorId: string }) =>
  database.transaction(async (tx) => {
    const row = await findOrgMcpServer(tx, id, { forUpdate: true })
    await tx.update(orgMcpServer).set({ deletedAt: new Date(), secretId: null }).where(liveServer(id))
    if (row.secretId) {
      await deleteOrgSecret(tx, row.secretId)
    }
    await insertAuditEvent(tx, {
      action: 'org_mcp_server.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_mcp_server', id },
      metadata: { name: row.name },
    })
  })

export type TestOrgMcpServerInput = { type: OrgMcpServerType; url: string; token?: string; serverId?: string }

/**
 * Test a draft with its typed key, or a saved server (`serverId`, no `token`) as it is stored: its
 * type, URL and key, whatever the body says. An SSE test with a key is a 422. Changes nothing, so
 * nothing is audited.
 */
export const testOrgMcpServer = async (
  database: QueryableDatabase,
  { type, url, token, serverId }: TestOrgMcpServerInput,
  deps: OrgUpstreamDeps = {},
): Promise<OrgMcpServerTestResult> => {
  if (!serverId || token !== undefined) {
    refuseKeyedSse(type, token !== undefined)
    return testOrgMcpUpstream({ type, url: validateOrgUrl(url), key: token ?? null }, deps)
  }
  const row = await findOrgMcpServer(database, serverId)
  refuseKeyedSse(row.type, row.secretId !== null)
  const key = row.secretId ? await readOrgSecretForUrlOrConflict(database, row.secretId, row.url) : null
  return testOrgMcpUpstream({ type: row.type, url: row.url, key }, deps)
}
