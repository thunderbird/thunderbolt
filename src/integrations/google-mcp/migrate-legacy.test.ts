/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getGoogleMcpStatus, saveGoogleMcpConnection } from '@/dal/google-mcp'
import { getIntegrationCredentials, saveIntegrationCredentials } from '@/dal/integrations'
import { getMcpServerCredentials } from '@/dal/mcp-secrets'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { legacyGoogleScope, migrateLegacyGoogleConnection } from './migrate-legacy'
import { googleMcpServices } from './services'

const { gmail, calendar } = googleMcpServices
const relayUrl = 'https://relay.example/v1'
const legacy = {
  oauthRelayUrl: relayUrl,
  access_token: 'legacy-access',
  refresh_token: 'legacy-refresh',
  expires_at: 1_000,
  profile: { email: 'user@example.com', name: 'User', picture: 'https://example.com/me.png' },
}
const fetchConfig = () => mock(async () => ({ clientId: 'client-id', services: [gmail, calendar] }))

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
beforeEach(resetTestDatabase)

describe('migrateLegacyGoogleConnection', () => {
  it('does nothing without a legacy connection', async () => {
    const config = fetchConfig()
    expect(await migrateLegacyGoogleConnection(getDb(), { fetchConfig: config })).toBe(false)
    expect(config).not.toHaveBeenCalled()
  })

  it('moves the token onto every enabled product and removes the legacy row', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, true)
    const config = fetchConfig()
    expect(await migrateLegacyGoogleConnection(getDb(), { fetchConfig: config })).toBe(true)
    expect(config).toHaveBeenCalledWith(relayUrl)
    expect(await getMcpServerCredentials(getDb(), gmail.serverId)).toEqual({
      type: 'oauth',
      access_token: 'legacy-access',
      refresh_token: 'legacy-refresh',
      expires_at: 1_000,
      clientId: 'client-id',
      issuer: 'https://accounts.google.com',
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      scope: legacyGoogleScope,
      oauthRelayUrl: relayUrl,
      profile: { email: 'user@example.com', name: 'User' },
      approvedUrl: gmail.url,
    })
    expect(await getMcpServerCredentials(getDb(), calendar.serverId)).toMatchObject({ approvedUrl: calendar.url })
    expect(await getIntegrationCredentials(getDb(), 'google')).toBeNull()
  })

  it('keeps the account connected but asks for a reconnect for the wider scopes', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, true)
    await migrateLegacyGoogleConnection(getDb(), { fetchConfig: fetchConfig() })
    expect(await getGoogleMcpStatus(getDb())).toEqual({
      connected: true,
      enabled: true,
      email: 'user@example.com',
      needsReconnect: true,
    })
  })

  it('keeps a disabled connection disabled', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, false)
    await migrateLegacyGoogleConnection(getDb(), { fetchConfig: fetchConfig() })
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ connected: true, enabled: false })
  })

  it('leaves the legacy row for a later attempt when the relay is unreachable', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, true)
    const unreachable = mock(async () => {
      throw new Error('offline')
    })
    await expect(migrateLegacyGoogleConnection(getDb(), { fetchConfig: unreachable })).rejects.toThrow('offline')
    expect(await getIntegrationCredentials(getDb(), 'google')).not.toBeNull()
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ connected: false })
  })
  it('leaves the legacy row when the server enables no Google product', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, true)
    const none = mock(async () => ({ clientId: 'client-id', services: [] }))
    expect(await migrateLegacyGoogleConnection(getDb(), { fetchConfig: none })).toBe(false)
    expect(await getIntegrationCredentials(getDb(), 'google')).not.toBeNull()
  })

  it('leaves a consent that finished while the relay was read', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, true)
    const freshConsent = {
      type: 'oauth' as const,
      access_token: 'fresh-access',
      issuer: 'https://accounts.google.com',
      profile: { email: 'user@example.com', name: 'User' },
    }
    const consentMeanwhile = mock(async () => {
      await saveGoogleMcpConnection(getDb(), [gmail, calendar], freshConsent)
      return { clientId: 'client-id', services: [gmail, calendar] }
    })
    expect(await migrateLegacyGoogleConnection(getDb(), { fetchConfig: consentMeanwhile })).toBe(false)
    expect(await getMcpServerCredentials(getDb(), gmail.serverId)).toMatchObject({ access_token: 'fresh-access' })
  })

  it('saves nothing once the identity that started it signs out', async () => {
    await saveIntegrationCredentials(getDb(), 'google', legacy, true)
    const controller = new AbortController()
    const signingOut = mock(async () => {
      controller.abort()
      return { clientId: 'client-id', services: [gmail, calendar] }
    })
    await expect(
      migrateLegacyGoogleConnection(getDb(), { fetchConfig: signingOut, signal: controller.signal }),
    ).rejects.toThrow()
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ connected: false })
    expect(await getIntegrationCredentials(getDb(), 'google')).not.toBeNull()
  })
})
