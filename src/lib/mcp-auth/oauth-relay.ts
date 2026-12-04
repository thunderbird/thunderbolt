/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { MisconfiguredOAuthError } from '@/lib/auth'
import { createIntegrationOAuthClient } from '@/lib/integration-oauth-client'
import type { OAuthRelayProvider } from './preregistered-clients'

type RelayConfig = { client_id: string; configured: boolean }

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
  getClientId: (relayUrl: string, provider: OAuthRelayProvider) => Promise<string>
  exchangeCode: (
    relayUrl: string,
    provider: OAuthRelayProvider,
    params: { code: string; codeVerifier: string; redirectUri: string },
  ) => Promise<OAuthTokens>
  refresh: (
    relayUrl: string,
    provider: OAuthRelayProvider,
    refreshToken: string,
    signal?: AbortSignal,
  ) => Promise<OAuthTokens>
}

/** The relay at `/v1/auth/<provider>/*`, shared with the Google and Microsoft integrations. */
export const backendOAuthRelay: OAuthRelay = {
  getClientId: async (relayUrl, provider) => {
    const config = await createIntegrationOAuthClient(relayUrl).get(`auth/${provider}/config`).json<RelayConfig>()
    if (!config.configured) {
      throw new MisconfiguredOAuthError(provider, config.client_id === '' ? 'both' : 'secret')
    }
    return config.client_id
  },
  exchangeCode: async (relayUrl, provider, { code, codeVerifier, redirectUri }) =>
    toOAuthTokens(
      await createIntegrationOAuthClient(relayUrl)
        .post(`auth/${provider}/exchange`, {
          json: { code, code_verifier: codeVerifier, redirect_uri: redirectUri },
        })
        .json<RelayTokens>(),
    ),
  refresh: async (relayUrl, provider, refreshToken, signal) =>
    toOAuthTokens(
      await createIntegrationOAuthClient(relayUrl)
        .post(`auth/${provider}/refresh`, { json: { refresh_token: refreshToken }, signal })
        .json<RelayTokens>(),
    ),
}
