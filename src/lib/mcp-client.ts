/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMCPClient } from '@ai-sdk/mcp'
import { getMcpServerCredentialsFor, type McpServerCredentials } from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getAuthToken } from './auth-token'
import { getClientInfo } from './client-identity'
import type { HttpClient } from './http'
import { ensureValidMcpOAuthToken } from './mcp-auth/ensure-valid-token'
import { buildMcpHeaders, createMcpTransport, type MCPTransportType } from './mcp-transport'
import { createProxyFetch } from './proxy-fetch'
import { orgMcpServerHeader } from '@shared/proxy-protocol'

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
    const fetchFn = createProxyFetch({
      cloudUrl,
      getProxyAuthToken: getAuthToken,
    })
    return ensureValidToken(db, serverId, url, fetchFn)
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
 *  saved for another URL is left out, so the server sees an unauthenticated request instead. */
export const connectMcpClient = async ({ db, httpClient, serverId, url, type, cloudUrl }: ConnectMcpClientOptions) => {
  const credentials = await getMcpServerCredentialsFor(db, serverId, url)
  const token = await resolveMcpAccessToken(db, serverId, url, credentials, cloudUrl)
  const headers = buildMcpHeaders(token)
  const transport = createMcpTransport(url, type, cloudUrl, headers, httpClient)
  const { name, version } = getClientInfo()
  return createMCPClient({ transport, clientName: name, version })
}

/**
 * Connect to an org MCP server. The device holds no credential for one, so nothing here reads or
 * sends one. With a key (`viaProxy`), every request goes through the backend proxy, named by the
 * server's id, and the backend adds the key; without one, it routes like any server.
 */
export const connectOrgMcpClient = ({
  httpClient,
  serverId,
  url,
  type,
  cloudUrl,
  viaProxy,
}: Omit<ConnectMcpClientOptions, 'db'> & { viaProxy: boolean }) => {
  const routing = viaProxy ? { alwaysProxy: true, outerHeaders: { [orgMcpServerHeader]: serverId } } : {}
  const transport = createMcpTransport(url, type, cloudUrl, buildMcpHeaders(), httpClient, routing)
  return createMCPClient({ transport })
}
