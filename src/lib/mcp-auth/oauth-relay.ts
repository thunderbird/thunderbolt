/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { MisconfiguredOAuthError, type OAuthProvider } from '@/lib/auth'
import { HttpError } from '@/lib/http'
import { createIntegrationOAuthClient } from '@/lib/integration-oauth-client'
import type { AuthProviderBackendConfig } from '@/types'

type RelayTokens = {
  access_token: string
  refresh_token?: string | null
  expires_in: number
  token_type: string
  scope?: string | null
}

/** The relay echoes the provider's response, with `null` where a field is absent. */
const toOAuthTokens = (tokens: RelayTokens): OAuthTokens => ({
  access_token: tokens.access_token,
  token_type: tokens.token_type,
  expires_in: tokens.expires_in,
  ...(tokens.refresh_token && { refresh_token: tokens.refresh_token }),
  ...(tokens.scope && { scope: tokens.scope }),
})

/** Token operations for a confidential client whose secret only the backend relay holds. */
export type OAuthRelay = {
  /** Reads the public client ID; throws `MisconfiguredOAuthError` when the deployment has no client. */
  getClientId: (relayUrl: string, provider: OAuthProvider, signal?: AbortSignal) => Promise<string>
  exchangeCode: (
    relayUrl: string,
    provider: OAuthProvider,
    params: { code: string; codeVerifier: string; redirectUri: string },
    signal?: AbortSignal,
  ) => Promise<OAuthTokens>
  /** Throws the SDK's `InvalidGrantError` when the provider rejects the refresh token. */
  refresh: (
    relayUrl: string,
    provider: OAuthProvider,
    refreshToken: string,
    signal?: AbortSignal,
  ) => Promise<OAuthTokens>
}

type RelayFetch = Parameters<typeof createIntegrationOAuthClient>[1]

/**
 * The relay at `/v1/auth/<provider>/*`, shared with the integrations. Its request shapes are
 * this module's own rather than `@/lib/auth`'s, whose provider table is for providers integrated
 * through their REST API and returns the integration's token type rather than the MCP SDK's.
 * `fetchFn` is injectable for tests.
 */
export const createBackendOAuthRelay = (fetchFn?: RelayFetch): OAuthRelay => {
  const client = (relayUrl: string) => createIntegrationOAuthClient(relayUrl, fetchFn)
  return {
    getClientId: async (relayUrl, provider, signal) => {
      const config = await client(relayUrl).get(`auth/${provider}/config`, { signal }).json<AuthProviderBackendConfig>()
      if (!config.configured) {
        throw new MisconfiguredOAuthError(provider, config.client_id === '' ? 'both' : 'secret')
      }
      return config.client_id
    },
    exchangeCode: async (relayUrl, provider, { code, codeVerifier, redirectUri }, signal) =>
      toOAuthTokens(
        await client(relayUrl)
          .post(`auth/${provider}/exchange`, {
            json: { code, code_verifier: codeVerifier, redirect_uri: redirectUri },
            signal,
          })
          .json<RelayTokens>(),
      ),
    refresh: async (relayUrl, provider, refreshToken, signal) => {
      try {
        return toOAuthTokens(
          await client(relayUrl)
            .post(`auth/${provider}/refresh`, { json: { refresh_token: refreshToken }, signal })
            .json<RelayTokens>(),
        )
      } catch (error) {
        // The relay answers a grant the provider rejected with 400 (its 5xx and 429 mean "retry later").
        if (error instanceof HttpError && error.response.status === 400) {
          throw new InvalidGrantError('The OAuth relay rejected the refresh token.')
        }
        throw error
      }
    },
  }
}

/** The relay with the platform's own fetch. */
export const backendOAuthRelay: OAuthRelay = createBackendOAuthRelay()
