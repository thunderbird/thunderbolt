/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@lingui/core'
import { clearMcpOAuthState, setMcpOAuthState } from '@/lib/mcp-auth/mcp-oauth-state'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import {
  fetchGoogleRelayConfig,
  getGoogleConnectErrorMessage,
  GoogleConnectError,
  isGoogleMcpCallback,
} from './consent'

const relayUrl = 'https://relay.example/v1'
const replyWith = (body: object) =>
  spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => Response.json(body), { preconnect: globalThis.fetch.preconnect }),
  )
const namesOf = async () => (await fetchGoogleRelayConfig(relayUrl)).services.map((service) => service.name)

beforeEach(() => {
  clearMcpOAuthState()
  sessionStorage.clear()
})
afterEach(() => {
  clearMcpOAuthState()
})

describe('fetchGoogleRelayConfig', () => {
  it('reads the client and the enabled products', async () => {
    using _ = replyWith({ client_id: 'client', configured: true, mcp_services: ['drive', 'gmail'] })
    expect(await fetchGoogleRelayConfig(relayUrl)).toMatchObject({ clientId: 'client' })
    expect(await namesOf()).toEqual(['drive', 'gmail'])
  })

  it('falls back to mail and calendar for a backend that predates the product list', async () => {
    using _ = replyWith({ client_id: 'client', configured: true })
    expect(await namesOf()).toEqual(['gmail', 'calendar'])
  })

  it('keeps an explicitly empty product list empty', async () => {
    using _ = replyWith({ client_id: 'client', configured: true, mcp_services: [] })
    expect(await namesOf()).toEqual([])
  })

  it('refuses a relay without a configured client', async () => {
    using _ = replyWith({ client_id: '', configured: false })
    await expect(fetchGoogleRelayConfig(relayUrl)).rejects.toThrow()
  })
})

describe('isGoogleMcpCallback', () => {
  it('claims only a callback for a handshake the Google connection started', () => {
    setMcpOAuthState({ serverId: 'google', stateNonce: 'nonce', integration: 'google', startedAt: Date.now() })
    expect(isGoogleMcpCallback({ code: 'code', state: 'nonce' })).toBe(true)
    expect(isGoogleMcpCallback({ code: 'code', state: 'other' })).toBe(false)
    setMcpOAuthState({ integration: null })
    expect(isGoogleMcpCallback({ code: 'code', state: 'nonce' })).toBe(false)
  })
})

describe('getGoogleConnectErrorMessage', () => {
  it('maps each Google failure to its message and leaves other errors alone', () => {
    const message = getGoogleConnectErrorMessage(new GoogleConnectError('declined'))
    expect(message && i18n._(message)).toBe('Google authorization was declined.')
    expect(getGoogleConnectErrorMessage(new Error('declined'))).toBeNull()
  })
})
