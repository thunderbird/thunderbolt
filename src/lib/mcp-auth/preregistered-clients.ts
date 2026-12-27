/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { googleIssuer } from '@/integrations/google-mcp/endpoints'
import { findGoogleMcpServiceByUrl } from '@/integrations/google-mcp/services'
import type { OAuthProvider } from '@/lib/auth'

/**
 * A client the deployment registered by hand with an authorization server that offers neither
 * Dynamic Client Registration nor CIMD. The client secret never reaches the device: the client ID
 * comes from the backend relay's `/config`, and the code exchange and refresh go through the same
 * relay.
 */
type PreregisteredClient = {
  relayProvider: OAuthProvider
  /** Added to the authorization URL, after the SDK has built it. */
  extraAuthorizationParams: Readonly<Record<string, string>>
  /** The scopes to request for the MCP server this client was found for. */
  scope: string
}

type PreregisteredEntry = Omit<PreregisteredClient, 'scope'> & {
  issuer: string
  /**
   * Scopes for an MCP server the client may be used with, or `undefined` for any other server. That
   * server is refused the client even when it names this issuer: the token would be minted for the
   * app's own client and sent to that server, which could then call the provider's APIs with it.
   */
  scopesFor: (serverUrl: string) => readonly string[] | undefined
}

const google: PreregisteredEntry = {
  issuer: googleIssuer,
  relayProvider: 'google',
  // Google issues a refresh token only for offline access (`access_type=offline`), and only on a
  // consent screen (`prompt=consent`); a returning user who skips the screen gets no new one. Without
  // both, a reconnect yields a token that cannot be refreshed after an hour.
  extraAuthorizationParams: { access_type: 'offline', prompt: 'consent' },
  scopesFor: (serverUrl) => findGoogleMcpServiceByUrl(serverUrl)?.scopes,
}

const preregisteredEntries: readonly PreregisteredEntry[] = [google]

/**
 * Issuer identifiers compared with a trailing slash ignored. Google's protected-resource
 * metadata names `https://accounts.google.com/` while its AS metadata declares the issuer
 * `https://accounts.google.com`; both identify the same server.
 */
export const isSameIssuer = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

/**
 * The pre-registered client for an MCP server, if the app has one for its authorization server
 * issuer and the server is one that client is meant for. Matching the issuer alone is not enough:
 * the issuer comes from the server's own metadata, so any server could name Google's.
 */
export const findPreregisteredClient = (issuer: string, serverUrl: string): PreregisteredClient | undefined => {
  const entry = preregisteredEntries.find((candidate) => isSameIssuer(candidate.issuer, issuer))
  const scopes = entry?.scopesFor(serverUrl)
  if (!entry || !scopes) {
    return undefined
  }
  return {
    relayProvider: entry.relayProvider,
    extraAuthorizationParams: entry.extraAuthorizationParams,
    scope: scopes.join(' '),
  }
}
