/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as microsoft from '@/integrations/microsoft/auth'
import type { HttpClient } from '@/lib/http'
import { setOAuthState } from '@/lib/oauth-state'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import { generateCodeChallenge, generateCodeVerifier } from '@/lib/pkce'
import { isTauri } from '@/lib/platform'
import { v4 as uuidv4 } from 'uuid'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type OAuthProvider = 'google' | 'microsoft'

/**
 * Providers still integrated through their own REST API, with this module's token flow.
 * Google is a set of built-in MCP servers instead (`src/integrations/google-mcp`).
 */
export type ApiOAuthProvider = Exclude<OAuthProvider, 'google'>

export type OAuthConfig = {
  clientId: string
  configured: boolean
  redirectUri: string
  scope: string
}

type MissingPart = 'both' | 'secret'

const providerLabels: Record<OAuthProvider, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
}

const envVarPrefixes: Record<OAuthProvider, string> = {
  google: 'GOOGLE',
  microsoft: 'MICROSOFT',
}

/**
 * Builds the user-facing error message shown when an OAuth provider is unconfigured.
 * The message names the exact env vars the operator must set on the backend.
 */
const buildMisconfiguredMessage = (provider: OAuthProvider, missing: MissingPart): string => {
  const label = providerLabels[provider]
  const prefix = envVarPrefixes[provider]
  if (missing === 'both') {
    return `${label} OAuth is not configured. Set ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET on the backend.`
  }
  return `${label} OAuth is not configured. Set ${prefix}_CLIENT_SECRET on the backend.`
}

export class MisconfiguredOAuthError extends Error {
  readonly provider: OAuthProvider
  readonly missing: MissingPart
  constructor(provider: OAuthProvider, missing: MissingPart) {
    super(buildMisconfiguredMessage(provider, missing))
    this.name = 'MisconfiguredOAuthError'
    this.provider = provider
    this.missing = missing
  }
}

export type OAuthTokens = {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type: string
  scope?: string
}

/** Provider-agnostic user info returned by every {@link ApiOAuthProvider}. */
export type OAuthUserInfo = {
  id: string
  email: string
  verified_email: boolean
  name: string
  given_name?: string
  family_name?: string
  picture?: string
}

const providers = {
  microsoft,
} as const satisfies Record<ApiOAuthProvider, typeof microsoft>

// ---------------------------------------------------------------------------
// Provider-agnostic wrappers
// ---------------------------------------------------------------------------

export const getOAuthConfig = async (httpClient: HttpClient, provider: ApiOAuthProvider): Promise<OAuthConfig> => {
  return providers[provider].getOAuthConfig(httpClient)
}

/**
 * Builds the OAuth authorization URL for the given provider.
 *
 * @param redirectUri - Optional redirect URI override for flows that determine
 *   the URI at runtime (e.g. loopback server). When provided, the **same value**
 *   must be passed to {@link exchangeCodeForTokens} for the same flow — OAuth
 *   providers reject the token exchange if the two redirect URIs differ.
 */
export const buildAuthUrl = async (
  httpClient: HttpClient,
  provider: ApiOAuthProvider,
  state: string,
  codeChallenge: string,
  redirectUri?: string,
): Promise<string> => {
  return providers[provider].buildAuthUrl(httpClient, state, codeChallenge, redirectUri)
}

/**
 * Exchanges an authorization code for OAuth tokens.
 *
 * @param redirectUri - Must match the value passed to {@link buildAuthUrl}
 *   for the same flow. Omit when buildAuthUrl was also called without one.
 */
export const exchangeCodeForTokens = async (
  httpClient: HttpClient,
  provider: ApiOAuthProvider,
  code: string,
  codeVerifier: string,
  redirectUri?: string,
): Promise<OAuthTokens> => {
  return providers[provider].exchangeCodeForTokens(httpClient, code, codeVerifier, redirectUri)
}

export const getUserInfo = async (provider: ApiOAuthProvider, accessToken: string): Promise<OAuthUserInfo> => {
  return providers[provider].getUserInfo(accessToken)
}

export const refreshAccessToken = async (
  httpClient: HttpClient,
  provider: ApiOAuthProvider,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<OAuthTokens> => {
  return providers[provider].refreshAccessToken(httpClient, refreshToken, signal)
}

// ---------------------------------------------------------------------------
// Redirect flow (web only)
// ---------------------------------------------------------------------------

export const redirectOAuthFlow = async (
  httpClient: HttpClient,
  provider: ApiOAuthProvider,
  oauthRelayUrl?: string,
): Promise<never> => {
  const signal = getIdentitySignal()
  if (isTauri()) {
    throw new Error('redirectOAuthFlow should only be used in the web environment')
  }

  const state = uuidv4()
  const codeVerifier = generateCodeVerifier()
  const codeChallenge = await generateCodeChallenge(codeVerifier)
  signal.throwIfAborted()

  const authUrl = await buildAuthUrl(httpClient, provider, state, codeChallenge)
  signal.throwIfAborted()

  setOAuthState({
    state,
    provider,
    verifier: codeVerifier,
    oauthRelayUrl,
  })

  window.location.assign(authUrl)
  throw new Error('Redirecting for OAuth')
}
