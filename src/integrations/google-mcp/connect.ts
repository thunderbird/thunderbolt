/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { saveGoogleMcpConnection } from '@/dal/google-mcp'
import type { McpOAuthCredentials } from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getAuthToken } from '@/lib/auth-token'
import { http } from '@/lib/http'
import { getIntegrationRelayUrl } from '@/lib/integration-oauth-client'
import { clearMcpOAuthState, getMcpOAuthState } from '@/lib/mcp-auth/mcp-oauth-state'
import { completeMcpOAuthFlow, startMcpOAuthFlow } from '@/lib/mcp-auth/web-oauth-flow'
import { createProxyFetch } from '@/lib/proxy-fetch'
import { getLocalSetting } from '@/stores/local-settings-store'
import { fetchGoogleRelayConfig, GoogleConnectError, type GoogleOAuthCallback } from './consent'
import { googleApisUrl } from './endpoints'
import { googleConnectionId, googleProductScopes, type GoogleMcpService } from './services'

/** Lets Settings show the connected account and onboarding greet the user by name. */
const identityScopes = ['openid', 'email', 'profile']

type GoogleProfile = { email: string; name: string }

type GoogleConnectResult = { status: 'redirected' } | { status: 'completed'; profile: GoogleProfile }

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

/**
 * Saves a granted token to every enabled product, remembering the account it belongs to. The
 * save commits only while the identity that started the consent is still signed in.
 */
const createConnectionSaver = (db: AnyDrizzleDatabase, services: readonly GoogleMcpService[], signal: AbortSignal) => {
  const saved: { profile?: GoogleProfile } = {}
  const save = async (credentials: McpOAuthCredentials) => {
    const profile = await fetchGoogleProfile(credentials.access_token)
    await saveGoogleMcpConnection(db, services, { ...credentials, profile }, { signal })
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

/**
 * Starts the one Google consent. Desktop completes inline through the loopback and returns the
 * connected profile; web and mobile leave the app, and {@link completeGoogleMcpConnect} finishes
 * the flow when the callback returns.
 */
export const startGoogleMcpConnect = async (
  db: AnyDrizzleDatabase,
  signal: AbortSignal,
): Promise<GoogleConnectResult> => {
  const { services } = await fetchGoogleRelayConfig(getIntegrationRelayUrl())
  const [primary] = services
  if (!primary) {
    throw new GoogleConnectError('no-products')
  }
  const saver = createConnectionSaver(db, services, signal)
  const result = await startMcpOAuthFlow({
    db,
    signal,
    serverId: googleConnectionId,
    serverUrl: primary.url,
    fetchFn: createGoogleOAuthFetch(),
    scope: googleConsentScope(services),
    integration: googleConnectionId,
    saveCredentials: saver.save,
  })
  return result.status === 'completed' ? { status: 'completed', profile: saver.profile() } : result
}

/** The products to save, from the relay that issued the client. Read before completion consumes the handshake. */
const readHandshakeServices = async (): Promise<GoogleMcpService[]> => {
  try {
    const { services } = await fetchGoogleRelayConfig(getMcpOAuthState().oauthRelayUrl ?? getIntegrationRelayUrl())
    if (services.length === 0) {
      throw new GoogleConnectError('no-products')
    }
    return services
  } catch (error) {
    clearMcpOAuthState()
    throw error
  }
}

/** Finishes a web or mobile Google consent from its callback and returns the connected profile. */
export const completeGoogleMcpConnect = async (
  db: AnyDrizzleDatabase,
  callback: GoogleOAuthCallback,
  signal: AbortSignal,
): Promise<GoogleProfile> => {
  // A pending handshake blocks every other authorization until it goes stale, so each early
  // exit settles it.
  if (callback.error || !callback.code) {
    clearMcpOAuthState()
    throw new GoogleConnectError(callback.error === 'access_denied' ? 'declined' : 'failed')
  }
  const services = await readHandshakeServices()
  const saver = createConnectionSaver(db, services, signal)
  await completeMcpOAuthFlow({
    db,
    signal,
    serverId: googleConnectionId,
    code: callback.code,
    returnedState: callback.state,
    returnedIss: callback.iss,
    fetchFn: createGoogleOAuthFetch(),
    saveCredentials: saver.save,
  })
  return saver.profile()
}
