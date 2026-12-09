/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { googleMcpServices } from '@/integrations/google-mcp/services'
import { McpOAuthNeedsReauthError } from '@/lib/mcp-auth/ensure-valid-token'
import { describe, expect, it } from 'bun:test'
import { googleNeedsReauth } from './reauth'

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
