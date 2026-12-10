/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { googleMcpServices } from '@/integrations/google-mcp/services'
import { McpOAuthNeedsReauthError } from '@/lib/mcp-auth/ensure-valid-token'
import { describe, expect, it } from 'bun:test'
import { googleNeedsReauth, googleProductErrors } from './reauth'

const gmailId = googleMcpServices.gmail.serverId
const rejected = Object.assign(new Error('HTTP 401'), { code: 401 })

describe('googleNeedsReauth', () => {
  it('asks for a new consent when a Google token failed to refresh', () => {
    expect(googleNeedsReauth([{ id: gmailId, error: new McpOAuthNeedsReauthError('x') }])).toBe(true)
  })

  it('asks for a new consent when Google rejects the token outright', () => {
    expect(googleNeedsReauth([{ id: gmailId, error: rejected }])).toBe(true)
  })

  it('ignores other errors and other servers', () => {
    expect(googleNeedsReauth([{ id: gmailId, error: new Error('offline') }])).toBe(false)
    expect(googleNeedsReauth([{ id: 'other-server', error: rejected }])).toBe(false)
    expect(googleNeedsReauth([{ id: gmailId }])).toBe(false)
  })
})

describe('googleProductErrors', () => {
  const forbidden = new Error('HTTP 403: Gmail MCP API has not been enabled')

  it('names the product behind each failed Google server', () => {
    expect(googleProductErrors([{ id: gmailId, isConnected: false, error: forbidden }])).toEqual([
      { title: 'Gmail', message: forbidden.message },
    ])
  })

  it('leaves token failures to the Reconnect prompt', () => {
    expect(googleProductErrors([{ id: gmailId, isConnected: false, error: rejected }])).toEqual([])
    expect(
      googleProductErrors([{ id: gmailId, isConnected: false, error: new McpOAuthNeedsReauthError('x') }]),
    ).toEqual([])
  })

  it('ignores connected, error-free and non-Google servers', () => {
    expect(googleProductErrors([{ id: gmailId, isConnected: true, error: forbidden }])).toEqual([])
    expect(googleProductErrors([{ id: gmailId, isConnected: false, error: null }])).toEqual([])
    expect(googleProductErrors([{ id: 'other-server', isConnected: false, error: forbidden }])).toEqual([])
  })
})
