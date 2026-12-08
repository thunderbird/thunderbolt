/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { googleMcpServiceNames } from '@shared/google-mcp-services'
import {
  findGoogleMcpServiceByUrl,
  googleMcpServices,
  googleProductScopes,
  isGoogleMcpServerId,
  resolveGoogleMcpServices,
} from './services'

describe('Google MCP services', () => {
  it('maps every product endpoint back to its product, trailing slash or not', () => {
    for (const name of googleMcpServiceNames) {
      const service = googleMcpServices[name]
      expect(findGoogleMcpServiceByUrl(service.url)).toBe(service)
      expect(findGoogleMcpServiceByUrl(`${service.url}/`)).toBe(service)
    }
  })

  it('knows no other server', () => {
    expect(findGoogleMcpServiceByUrl('https://chatmcp.googleapis.com/mcp/v1')).toBeUndefined()
    expect(findGoogleMcpServiceByUrl('https://example.com/gmailmcp/mcp/v1')).toBeUndefined()
    expect(isGoogleMcpServerId('google')).toBe(false)
    expect(isGoogleMcpServerId('google-gmail')).toBe(true)
  })

  it('resolves enabled names in order and ignores unknown ones', () => {
    expect(resolveGoogleMcpServices(['calendar', 'chat', 'gmail']).map((service) => service.name)).toEqual([
      'calendar',
      'gmail',
    ])
  })

  it('lists each shared scope once', () => {
    const scopes = googleProductScopes([googleMcpServices.drive, googleMcpServices.docs])
    expect(scopes).toEqual([
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/drive.file',
      'https://www.googleapis.com/auth/documents',
    ])
  })
})
