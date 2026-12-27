/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { clearMcpOAuthState, getMcpOAuthState, setMcpOAuthState } from '@/lib/mcp-auth/mcp-oauth-state'
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { completeGoogleMcpConnect, googleConsentScope, startGoogleMcpConnect } from './connect'
import { GoogleConnectError } from './consent'
import { googleMcpServices } from './services'

const scopesOf = (scope: string) => scope.split(' ')

describe('googleConsentScope', () => {
  it('asks for the account identity and each enabled product', () => {
    const scopes = scopesOf(googleConsentScope([googleMcpServices.gmail, googleMcpServices.calendar]))
    expect(scopes).toEqual(expect.arrayContaining(['openid', 'email', 'profile']))
    expect(scopes).toContain('https://www.googleapis.com/auth/gmail.modify')
    expect(scopes).toContain('https://www.googleapis.com/auth/calendar.events')
    expect(scopes).not.toContain('https://www.googleapis.com/auth/drive.readonly')
  })

  it('requests a scope shared by several products once', () => {
    const scopes = scopesOf(googleConsentScope([googleMcpServices.drive, googleMcpServices.docs]))
    expect(scopes.filter((scope) => scope === 'https://www.googleapis.com/auth/drive.readonly')).toHaveLength(1)
    expect(scopes).toContain('https://www.googleapis.com/auth/documents')
  })
})

describe('Google consent early exits', () => {
  const signal = new AbortController().signal
  const callback = { code: 'code', state: 'nonce' }
  const pendingHandshake = () =>
    setMcpOAuthState({ serverId: 'google', stateNonce: 'nonce', integration: 'google', startedAt: Date.now() })
  const relayReplies = (body: object) =>
    spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(async () => Response.json(body), { preconnect: globalThis.fetch.preconnect }),
    )
  const reasonOf = async (pending: Promise<unknown>) => {
    const error = await pending.catch((caught: unknown) => caught)
    return error instanceof GoogleConnectError ? error.reason : error
  }

  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    clearMcpOAuthState()
  })

  it('refuses to start when the server enables no product', async () => {
    using _ = relayReplies({ client_id: 'client', configured: true, mcp_services: [] })
    expect(await reasonOf(startGoogleMcpConnect(getDb(), signal))).toBe('no-products')
  })

  it.each([
    ['access_denied', 'declined'],
    ['server_error', 'failed'],
  ])('settles the handshake when Google returns %s', async (error, reason) => {
    pendingHandshake()
    expect(await reasonOf(completeGoogleMcpConnect(getDb(), { state: 'nonce', error }, signal))).toBe(reason)
    expect(getMcpOAuthState().stateNonce).toBeNull()
  })

  it('settles the handshake when the relay config cannot be read', async () => {
    pendingHandshake()
    using _ = spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
    await expect(completeGoogleMcpConnect(getDb(), callback, signal)).rejects.toThrow()
    expect(getMcpOAuthState().stateNonce).toBeNull()
  })

  it('settles the handshake when the server no longer enables any product', async () => {
    pendingHandshake()
    using _ = relayReplies({ client_id: 'client', configured: true, mcp_services: [] })
    expect(await reasonOf(completeGoogleMcpConnect(getDb(), callback, signal))).toBe('no-products')
    expect(getMcpOAuthState().stateNonce).toBeNull()
  })
})
