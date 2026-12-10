/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMCPClient } from '@ai-sdk/mcp'
import { getMcpServerCredentialsFor, type McpServerCredentials } from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getAuthToken } from './auth-token'
import { getClientInfo } from './client-identity'
import type { HttpClient } from './http'
import { getIdentitySignal } from './identity-lifetime'
import { ensureValidMcpOAuthToken, refreshRejectedMcpOAuthToken } from './mcp-auth/ensure-valid-token'
import { buildMcpHeaders, createMcpTransport, type MCPTransportType } from './mcp-transport'
import { isUnauthorizedError } from './mcp-unauthorized-error'
import { createProxyFetch } from './proxy-fetch'

/** Build a proxy-routed fetch carrying the session bearer for OAuth token refresh requests. */
const buildOAuthRefreshFetch = (cloudUrl: string) =>
  createProxyFetch({
    cloudUrl,
    getProxyAuthToken: getAuthToken,
  })

/**
 * Resolve a server's bearer token, refreshing OAuth credentials with the same
 * routing policy as the transport. The refresh function is injectable for
 * tests; production shares the existing token-refresh deduplication.
 */
export const resolveMcpAccessToken = async (
  db: AnyDrizzleDatabase,
  serverId: string,
  url: string,
  credentials: McpServerCredentials | null,
  cloudUrl: string,
  ensureValidToken: typeof ensureValidMcpOAuthToken = ensureValidMcpOAuthToken,
): Promise<string | undefined> => {
  if (credentials?.type === 'bearer') {
    return credentials.token
  }
  if (credentials?.type === 'oauth') {
    return ensureValidToken(db, serverId, url, buildOAuthRefreshFetch(cloudUrl))
  }
  return undefined
}

type ConnectMcpClientOptions = {
  db: AnyDrizzleDatabase
  httpClient: HttpClient
  serverId: string
  url: string
  type: MCPTransportType
  cloudUrl: string
}

/** Connect using freshly read credentials so reconnects pick up token rotation. A credential
 *  saved for another URL is left out, so the server sees an unauthenticated request instead.
 *  When an OAuth initialize handshake still receives HTTP 401 for the stored access token
 *  (e.g. early server-side expiry, revocation, or a token issued without `expires_in`), refresh
 *  that rejected token once and retry. */
export const connectMcpClient = async ({ db, httpClient, serverId, url, type, cloudUrl }: ConnectMcpClientOptions) => {
  const signal = getIdentitySignal()
  const dial = (token: string | undefined) => {
    const headers = buildMcpHeaders(token)
    const transport = createMcpTransport(url, type, cloudUrl, headers, httpClient)
    const { name, version } = getClientInfo()
    return createMCPClient({ transport, clientName: name, version })
  }

  const credentials = await getMcpServerCredentialsFor(db, serverId, url)
  const token = await resolveMcpAccessToken(db, serverId, url, credentials, cloudUrl)
  try {
    return await dial(token)
  } catch (err) {
    // Only refresh when the server rejected the exact stored OAuth token we sent;
    // if resolveMcpAccessToken already refreshed it, another rotation cannot cure a 401.
    if (credentials?.type !== 'oauth' || token !== credentials.access_token || !isUnauthorizedError(err)) {
      throw err
    }
    signal.throwIfAborted()
    const refreshedToken = await refreshRejectedMcpOAuthToken(
      db,
      serverId,
      url,
      buildOAuthRefreshFetch(cloudUrl),
      token,
    )
    signal.throwIfAborted()
    return dial(refreshedToken)
  }
}
