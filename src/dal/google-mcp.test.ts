/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { googleMcpServices, googleProductScopes } from '@/integrations/google-mcp/services'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import {
  deleteGoogleMcpConnection,
  getGoogleMcpStatus,
  saveGoogleMcpConnection,
  setGoogleMcpEnabled,
} from './google-mcp'
import { getMcpServerCredentials } from './mcp-secrets'
import { getAllMcpServers } from './mcp-servers'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

const { gmail, calendar, drive } = googleMcpServices
const credentials = {
  type: 'oauth' as const,
  access_token: 'access',
  refresh_token: 'refresh',
  expires_at: Date.now() + 3_600_000,
  issuer: 'https://accounts.google.com',
  oauthRelayUrl: 'http://localhost:8000/v1',
  profile: { email: 'user@example.com', name: 'User' },
}

const activeIds = async () => (await getAllMcpServers(getDb())).map((server) => server.id).sort()

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
beforeEach(resetTestDatabase)

describe('saveGoogleMcpConnection', () => {
  it('creates each enabled product with the shared credential bound to its own URL', async () => {
    await saveGoogleMcpConnection(getDb(), [gmail, calendar], credentials)
    expect(await activeIds()).toEqual([calendar.serverId, gmail.serverId])
    expect(await getMcpServerCredentials(getDb(), gmail.serverId)).toMatchObject({
      access_token: 'access',
      approvedUrl: gmail.url,
    })
    expect(await getMcpServerCredentials(getDb(), calendar.serverId)).toMatchObject({ approvedUrl: calendar.url })
  })

  it('revives a disconnected product and removes products no longer enabled', async () => {
    await saveGoogleMcpConnection(getDb(), [gmail, drive], credentials)
    await deleteGoogleMcpConnection(getDb())
    await saveGoogleMcpConnection(getDb(), [gmail, calendar], { ...credentials, access_token: 'renewed' })
    expect(await activeIds()).toEqual([calendar.serverId, gmail.serverId])
    expect(await getMcpServerCredentials(getDb(), gmail.serverId)).toMatchObject({ access_token: 'renewed' })
    expect(await getMcpServerCredentials(getDb(), drive.serverId)).toBeNull()
  })
})

describe('Google MCP status', () => {
  it('reports disconnected with no products', async () => {
    expect(await getGoogleMcpStatus(getDb())).toEqual({
      connected: false,
      enabled: false,
      email: null,
      needsReconnect: false,
    })
  })

  it('reports the connected account and follows the enabled toggle', async () => {
    await saveGoogleMcpConnection(getDb(), [gmail, calendar], credentials)
    expect(await getGoogleMcpStatus(getDb())).toEqual({
      connected: true,
      enabled: true,
      email: 'user@example.com',
      needsReconnect: false,
    })
    await setGoogleMcpEnabled(getDb(), false)
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ connected: true, enabled: false })
  })

  it('reports disconnected after the connection is removed', async () => {
    await saveGoogleMcpConnection(getDb(), [gmail], credentials)
    await deleteGoogleMcpConnection(getDb())
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ connected: false })
    expect(await activeIds()).toEqual([])
  })

  it('asks for a reconnect when a product lacks scopes it needs', async () => {
    const readOnly = 'https://www.googleapis.com/auth/gmail.readonly'
    await saveGoogleMcpConnection(getDb(), [gmail], { ...credentials, scope: readOnly })
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ connected: true, needsReconnect: true })
  })

  it('needs no reconnect when the granted scopes cover every product', async () => {
    const granted = googleProductScopes([gmail, calendar]).join(' ')
    await saveGoogleMcpConnection(getDb(), [gmail, calendar], { ...credentials, scope: `openid ${granted}` })
    expect(await getGoogleMcpStatus(getDb())).toMatchObject({ needsReconnect: false })
  })
})
