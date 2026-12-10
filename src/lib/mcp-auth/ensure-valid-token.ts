/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { refreshAuthorization as sdkRefreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js'
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { AuthorizationServerMetadata } from '@modelcontextprotocol/sdk/shared/auth.js'
import { resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  getMcpServerCredentialSnapshotFor,
  updateMcpServerCredentialsIfCurrent,
  type McpOAuthClientAuthMethod,
  type McpServerCredentials,
} from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { isTokenFresh } from '@/integrations/oauth-credentials'
import { credentialDestination } from '@/lib/credential-destination'
import { getIdentitySignal } from '@/lib/identity-lifetime'

/**
 * Thrown when an MCP OAuth token can no longer be refreshed (refresh token
 * revoked, expired, reuse-detected, or its client rejected). The caller surfaces
 * this as a clean re-authorization prompt on the server card.
 */
export class McpOAuthNeedsReauthError extends Error {
  readonly serverId: string

  constructor(serverId: string, cause?: unknown) {
    super(`MCP server ${serverId} requires re-authorization`)
    this.name = 'McpOAuthNeedsReauthError'
    this.serverId = serverId
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

/**
 * OAuth error codes after which retrying the same refresh cannot succeed, so the card offers Authorize.
 * Metabase answers a rotated-away refresh token with `invalid_request` ("The token request is invalid."),
 * the same body it sends for a malformed request, so the two cannot be told apart; a new authorization
 * (fresh client and tokens) is the only recovery for either, and the SDK error stays attached as `cause`.
 * Transient `server_error` and `temporarily_unavailable` stay retryable.
 */
const credentialRejectedCodes = new Set(['invalid_grant', 'invalid_request', 'invalid_client', 'unauthorized_client'])

/** Supply the token endpoint and registered client authentication method for refresh. */
const buildMetadata = (
  issuer: string,
  tokenEndpoint: string,
  authMethod?: McpOAuthClientAuthMethod,
): AuthorizationServerMetadata => ({
  issuer,
  authorization_endpoint: issuer,
  token_endpoint: tokenEndpoint,
  response_types_supported: ['code'],
  ...(authMethod ? { token_endpoint_auth_methods_supported: [authMethod] } : {}),
})

type RefreshFn = typeof sdkRefreshAuthorization

/**
 * In-flight token lookups/refreshes keyed by server id and destination, so
 * concurrent callers for one credential coalesce onto a single refresh instead
 * of each presenting the same rotating refresh token, and a caller for another
 * URL never receives a token refreshed for the old one. Entries belong to one
 * database and identity, and record the rejected access token when triggered by
 * a server 401 so a caller holding a rejected token never joins an ordinary run
 * that could hand that same token back; the credential compare-and-swap below
 * also rejects results superseded by another authorization.
 */
const tokenRefreshInFlight = new Map<
  string,
  { db: AnyDrizzleDatabase; signal: AbortSignal; rejectedAccessToken?: string; promise: Promise<string> }
>()

/**
 * Serialize and coalesce OAuth token resolution for one server and destination
 * across the per-server Web Lock and in-flight map, bypassing local freshness
 * only while `rejectedAccessToken` still matches the stored token.
 */
const requestValidMcpOAuthToken = (
  db: AnyDrizzleDatabase,
  serverId: string,
  url: string,
  fetchFn: FetchLike,
  refreshAuthorization: RefreshFn,
  rejectedAccessToken?: string,
): Promise<string> => {
  const signal = getIdentitySignal()
  const key = `${serverId} ${credentialDestination(url) ?? url}`
  const inFlight = tokenRefreshInFlight.get(key)
  // A caller holding a rejected token must not join a run that may hand that token back.
  const canJoin = rejectedAccessToken === undefined || inFlight?.rejectedAccessToken === rejectedAccessToken
  if (inFlight?.signal === signal && inFlight.db === db && canJoin) {
    return inFlight.promise
  }
  // Evict on settle so the next call re-reads credentials and a failed refresh
  // is retried rather than replaying a poisoned promise.
  const promise = navigator.locks
    .request(`mcp-oauth:${serverId}`, { signal }, () =>
      resolveValidMcpOAuthToken(db, serverId, url, fetchFn, refreshAuthorization, signal, rejectedAccessToken),
    )
    .finally(() => {
      if (tokenRefreshInFlight.get(key)?.promise === promise) {
        tokenRefreshInFlight.delete(key)
      }
    })
  tokenRefreshInFlight.set(key, { db, signal, rejectedAccessToken, promise })
  return promise
}

/**
 * Returns a valid MCP OAuth access token for the server, refreshing proactively
 * when it is near expiry (60s buffer, mirroring `ensureValidOAuthToken`).
 *
 * Concurrent calls for the same server share one in-flight refresh: OAuth 2.1
 * reuse-detection rejects a second presentation of a rotating refresh token with
 * `invalid_grant`, which would otherwise force a needless re-authorization.
 *
 * On refresh the rotated refresh token replaces the stored one and `expires_at`
 * is recomputed from the new `expires_in` (a response without `expires_in` is
 * stored as non-expiring, never as the stale pre-refresh timestamp, which would
 * trigger a refresh on every subsequent connect). Only a credential saved for
 * `url` is used. The refresh request sends the RFC 8707 `resource` pinned during
 * authorization, or `url` for older credentials that have none. A rejected refresh
 * token or client (`credentialRejectedCodes`) surfaces as `McpOAuthNeedsReauthError`
 * so the UI can prompt a clean re-authorization. `refreshAuthorization` is injectable
 * for tests.
 */
export const ensureValidMcpOAuthToken = (
  db: AnyDrizzleDatabase,
  serverId: string,
  url: string,
  fetchFn: FetchLike,
  refreshAuthorization: RefreshFn = sdkRefreshAuthorization,
): Promise<string> => requestValidMcpOAuthToken(db, serverId, url, fetchFn, refreshAuthorization)

/**
 * Refreshes an MCP OAuth access token that the server rejected with HTTP 401
 * even though the local clock still considers it fresh (or non-expiring).
 *
 * Shares the same per-server lock and in-flight coalescing as
 * {@link ensureValidMcpOAuthToken}. Only refreshes while `rejectedAccessToken`
 * is still the stored access token; if another caller, tab, or re-authorization
 * already replaced it, returns the replacement token without rotating again.
 */
export const refreshRejectedMcpOAuthToken = (
  db: AnyDrizzleDatabase,
  serverId: string,
  url: string,
  fetchFn: FetchLike,
  rejectedAccessToken: string,
  refreshAuthorization: RefreshFn = sdkRefreshAuthorization,
): Promise<string> => requestValidMcpOAuthToken(db, serverId, url, fetchFn, refreshAuthorization, rejectedAccessToken)

const resolveValidMcpOAuthToken = async (
  db: AnyDrizzleDatabase,
  serverId: string,
  url: string,
  fetchFn: FetchLike,
  refreshAuthorization: RefreshFn,
  signal: AbortSignal,
  rejectedAccessToken?: string,
): Promise<string> => {
  signal.throwIfAborted()
  const snapshot = await getMcpServerCredentialSnapshotFor(db, serverId, url)
  signal.throwIfAborted()
  const cred = snapshot?.credentials
  if (!snapshot || cred?.type !== 'oauth') {
    throw new Error(`MCP server ${serverId} has no OAuth credentials`)
  }

  // A token with no expiry never needs proactive refresh; the server's 401
  // overrides local freshness only while the rejected token is still stored.
  const locallyFresh = cred.expires_at === undefined || isTokenFresh(cred.expires_at)
  if (locallyFresh && cred.access_token !== rejectedAccessToken) {
    return cred.access_token
  }

  const { refresh_token: refreshToken, issuer, tokenEndpoint, clientId } = cred
  if (!refreshToken || !issuer || !tokenEndpoint || !clientId) {
    throw new McpOAuthNeedsReauthError(serverId)
  }

  const resource = cred.resource ? new URL(cred.resource) : resourceUrlFromServerUrl(url)

  const tokens = await (async () => {
    try {
      return await refreshAuthorization(issuer, {
        metadata: buildMetadata(issuer, tokenEndpoint, cred.tokenEndpointAuthMethod),
        clientInformation: {
          client_id: clientId,
          client_secret: cred.clientSecret,
          token_endpoint_auth_method: cred.tokenEndpointAuthMethod,
        },
        refreshToken,
        resource,
        fetchFn: (input, init) => {
          signal.throwIfAborted()
          const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
          return fetchFn(input, {
            ...init,
            signal: AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]),
          })
        },
      })
    } catch (err) {
      signal.throwIfAborted()
      if (err instanceof OAuthError && credentialRejectedCodes.has(err.errorCode)) {
        throw new McpOAuthNeedsReauthError(serverId, err)
      }
      throw err
    }
  })()

  const credentials: McpServerCredentials = {
    ...cred,
    approvedUrl: url,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? cred.refresh_token,
    expires_at: tokens.expires_in !== undefined ? Date.now() + tokens.expires_in * 1000 : undefined,
    scope: tokens.scope ?? cred.scope,
  }
  // Only the credential that was refreshed, on the URL it was refreshed for, is replaced: a
  // re-authorization that landed meanwhile (maybe for another URL) must not be overwritten.
  await updateMcpServerCredentialsIfCurrent(db, serverId, credentials, {
    expectedCredentials: snapshot.serialized,
    expectedUrl: url,
    signal,
  })

  signal.throwIfAborted()
  return tokens.access_token
}
