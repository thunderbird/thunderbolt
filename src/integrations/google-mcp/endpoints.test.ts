/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { googleIssuer, googleMcpUrl, googleTokenEndpoint } from './endpoints'

describe('Google endpoints without a fake', () => {
  it('names the real issuer, token endpoint and product hosts', () => {
    expect(googleIssuer).toBe('https://accounts.google.com')
    expect(googleTokenEndpoint).toBe('https://oauth2.googleapis.com/token')
    expect(googleMcpUrl('gmail')).toBe('https://gmailmcp.googleapis.com/mcp/v1')
  })
})
