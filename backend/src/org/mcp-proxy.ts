/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { orgMcpServer } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { and, eq } from 'drizzle-orm'
import { canUseOrgResource } from './access'
import { createOrgResourceDenialRecorder, type OrgResourceDenialReason } from './audit'
import { OrgSecretNotFoundError, OrgSecretUrlMismatchError, readOrgSecretForUrl } from './secrets'
import { isSameOrgUrl } from './url'

/** What the proxy does with a request for an org MCP server: send it to `url` with `authorization`, or refuse it. */
export type OrgMcpProxyDecision = { ok: true; url: string; authorization: string | null } | { ok: false }

export type OrgMcpProxyRequest = {
  user: { id: string; isAnonymous?: boolean | null }
  serverId: string
  targetUrl: string
}

export type ResolveOrgMcp = (request: OrgMcpProxyRequest) => Promise<OrgMcpProxyDecision>

const refused: OrgMcpProxyDecision = { ok: false }

const maxServerIdLength = 255

/**
 * The proxy's check for a request naming an org MCP server. The caller must be a member with
 * access, the server live and enabled, and the target the server's stored URL. The request then
 * goes to the stored URL, never the caller's string, with the server's key when it has one. Each
 * refusal of a member is recorded within the denial budget; an id with no row counts as deleted.
 */
export const createOrgMcpProxyResolver = (auth: Auth, database: typeof DbType): ResolveOrgMcp => {
  const recordDenial = createOrgResourceDenialRecorder(database)

  const deny = async ({ user, serverId }: OrgMcpProxyRequest, reason: OrgResourceDenialReason) => {
    await recordDenial({
      actor: { id: user.id, isAnonymous: user.isAnonymous },
      target: { type: 'org_mcp_server', id: serverId },
      reason,
    })
    return refused
  }

  return async (request) => {
    // An id is a UUID; anything far longer is refused before it reaches the audit log.
    if (request.user.isAnonymous || request.serverId.length > maxServerIdLength) {
      return refused
    }
    const { adapter } = await auth.$context
    if (
      !(await canUseOrgResource({ adapter, database }, request.user.id, { type: 'mcp_server', id: request.serverId }))
    ) {
      return deny(request, 'NO_ACCESS')
    }
    const [server] = await database
      .select({
        url: orgMcpServer.url,
        type: orgMcpServer.type,
        enabled: orgMcpServer.enabled,
        secretId: orgMcpServer.secretId,
        deletedAt: orgMcpServer.deletedAt,
      })
      .from(orgMcpServer)
      .where(and(eq(orgMcpServer.id, request.serverId), eq(orgMcpServer.orgId, getCurrentOrganizationId())))
    if (!server || server.deletedAt) {
      return deny(request, 'DELETED')
    }
    if (!server.enabled) {
      return deny(request, 'DISABLED')
    }
    if (!isSameOrgUrl(request.targetUrl, server.url)) {
      return deny(request, 'SECRET_URL_MISMATCH')
    }
    // An SSE server posts to endpoints it advertises, so it never gets a key, even one a save let through.
    if (!server.secretId || server.type === 'sse') {
      return { ok: true, url: server.url, authorization: null }
    }
    try {
      const key = await readOrgSecretForUrl(database, server.secretId, server.url)
      return { ok: true, url: server.url, authorization: `Bearer ${key}` }
    } catch (error) {
      // The key was cleared or rebound while this request was on its way: refused, and recorded.
      if (error instanceof OrgSecretNotFoundError || error instanceof OrgSecretUrlMismatchError) {
        return deny(request, 'SECRET_URL_MISMATCH')
      }
      throw error
    }
  }
}
