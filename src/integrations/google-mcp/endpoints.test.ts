/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { googleMcpServiceNames } from '@shared/google-mcp-services'
import { googleIssuer, googleMcpServiceOf, googleMcpUrl } from './endpoints'

describe('Google endpoints without a fake', () => {
  it('names the real issuer and product hosts', () => {
    expect(googleIssuer).toBe('https://accounts.google.com')
    expect(googleMcpUrl('gmail')).toBe('https://gmailmcp.googleapis.com/mcp/v1')
  })

  it('maps every product endpoint back to its product, trailing slash or not', () => {
    for (const name of googleMcpServiceNames) {
      expect(googleMcpServiceOf(googleMcpUrl(name))).toBe(name)
      expect(googleMcpServiceOf(`${googleMcpUrl(name)}/`)).toBe(name)
    }
  })

  it('knows no other server', () => {
    expect(googleMcpServiceOf('https://chatmcp.googleapis.com/mcp/v1')).toBeUndefined()
    expect(googleMcpServiceOf('https://example.com/gmailmcp/mcp/v1')).toBeUndefined()
  })
})
