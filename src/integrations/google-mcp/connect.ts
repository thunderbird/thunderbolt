/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { saveGoogleMcpConnection } from '@/dal/google-mcp'
import type { McpServerCredentials } from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { MisconfiguredOAuthError } from '@/lib/auth'
import { getAuthToken } from '@/lib/auth-token'
import { http } from '@/lib/http'
import { createIntegrationOAuthClient, getIntegrationRelayUrl } from '@/lib/integration-oauth-client'
import { clearMcpOAuthState, getMcpOAuthState, isIntegrationMcpOAuthCallback } from '@/lib/mcp-auth/mcp-oauth-state'
import { completeMcpOAuthFlow, startMcpOAuthFlow } from '@/lib/mcp-auth/web-oauth-flow'
import { createProxyFetch } from '@/lib/proxy-fetch'
import { getLocalSetting } from '@/stores/local-settings-store'
import { googleApisUrl } from './endpoints'
import { googleConnectionId, googleProductScopes, resolveGoogleMcpServices, type GoogleMcpService } from './services'

/** Lets Settings show the connected account and onboarding greet the user by name. */
const identityScopes = ['openid', 'email', 'profile']

export type GoogleProfile = { email: string; name: string }

export type GoogleConnectResult = { status: 'redirected' } | { status: 'completed'; profile: GoogleProfile }

type GoogleOAuthCredentials = Extract<McpServerCredentials, { type: 'oauth' }>

export type GoogleRelayConfig = { clientId: string; services: GoogleMcpService[] }

/**
 * Reads the deployment's Google client and the Workspace products it enabled
 * (`GOOGLE_MCP_SERVICES`) from its relay.
 */
export const fetchGoogleRelayConfig = async (relayUrl: string): Promise<GoogleRelayConfig> => {
  const config = await createIntegrationOAuthClient(relayUrl)
    .get('auth/google/config')
    .json<{ client_id: string; configured: boolean; mcp_services?: string[] }>()
  if (!config.configured) {
    throw new MisconfiguredOAuthError('google', config.client_id === '' ? 'both' : 'secret')
  }
  return { clientId: config.client_id, services: resolveGoogleMcpServices(config.mcp_services ?? []) }
}

/** One consent for every enabled product: each product's documented scopes, plus the account's identity. */
export const googleConsentScope = (services: readonly GoogleMcpService[]): string =>
  [...new Set([...identityScopes, ...googleProductScopes(services)])].join(' ')

const fetchGoogleProfile = async (accessToken: string): Promise<GoogleProfile> => {
  const info = await http
    .get(`${googleApisUrl}/oauth2/v2/userinfo`, { headers: { Authorization: `Bearer ${accessToken}` } })
    .json<{ email: string; name: string }>()
  return { email: info.email, name: info.name }
}

/** Discovery runs on web through `/v1/proxy`: Google's MCP hosts refuse cross-origin browser requests. */
const createGoogleOAuthFetch = () =>
  createProxyFetch({ cloudUrl: getLocalSetting('cloudUrl'), getProxyAuthToken: getAuthToken })

/** Saves a granted token to every enabled product, remembering the account it belongs to. */
const createConnectionSaver = (db: AnyDrizzleDatabase, services: readonly GoogleMcpService[]) => {
  const saved: { profile?: GoogleProfile } = {}
  const save = async (credentials: GoogleOAuthCredentials) => {
    const profile = await fetchGoogleProfile(credentials.access_token)
    await saveGoogleMcpConnection(db, services, { ...credentials, profile })
    saved.profile = profile
  }
  const profile = (): GoogleProfile => {
    if (!saved.profile) {
      throw new Error('Google authorization finished without saving a connection')
    }
    return saved.profile
  }
  return { save, profile }
}

export type GoogleOAuthCallback = { code?: string; state?: string; iss?: string; error?: string }

/** True when an OAuth callback belongs to the pending Google consent. */
export const isGoogleMcpCallback = (callback: GoogleOAuthCallback): boolean =>
  isIntegrationMcpOAuthCallback({ code: callback.code, state: callback.state, error: callback.error }) &&
  getMcpOAuthState().serverId === googleConnectionId

/**
 * Starts the one Google consent. Desktop completes inline through the loopback and returns the
 * connected profile; web and mobile leave the app, and {@link completeGoogleMcpConnect} finishes
 * the flow when the callback returns.
 */
export const startGoogleMcpConnect = async (db: AnyDrizzleDatabase): Promise<GoogleConnectResult> => {
  const { services } = await fetchGoogleRelayConfig(getIntegrationRelayUrl())
  const [primary] = services
  if (!primary) {
    throw new Error('This server has no Google products enabled.')
  }
  const saver = createConnectionSaver(db, services)
  const result = await startMcpOAuthFlow({
    db,
    serverId: googleConnectionId,
    serverUrl: primary.url,
    fetchFn: createGoogleOAuthFetch(),
    scope: googleConsentScope(services),
    integration: googleConnectionId,
    saveCredentials: saver.save,
  })
  return result.status === 'completed' ? { status: 'completed', profile: saver.profile() } : result
}

/** Finishes a web or mobile Google consent from its callback and returns the connected profile. */
export const completeGoogleMcpConnect = async (
  db: AnyDrizzleDatabase,
  callback: GoogleOAuthCallback,
): Promise<GoogleProfile> => {
  if (callback.error || !callback.code) {
    // Settle the handshake, or it blocks every other authorization until it goes stale.
    clearMcpOAuthState()
    throw new Error(callback.error || 'Google authorization was cancelled.')
  }
  // Read before completion clears the handshake: the products come from the relay that issued the client.
  const { services } = await fetchGoogleRelayConfig(getMcpOAuthState().oauthRelayUrl ?? getIntegrationRelayUrl())
  const saver = createConnectionSaver(db, services)
  await completeMcpOAuthFlow({
    db,
    serverId: googleConnectionId,
    code: callback.code,
    returnedState: callback.state,
    returnedIss: callback.iss,
    fetchFn: createGoogleOAuthFetch(),
    saveCredentials: saver.save,
  })
  return saver.profile()
}
