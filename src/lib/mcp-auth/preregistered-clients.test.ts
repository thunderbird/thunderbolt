/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { findPreregisteredClient, isSameIssuer } from './preregistered-clients'

describe('isSameIssuer', () => {
  it('ignores a trailing slash, as Google publishes one issuer both ways', () => {
    expect(isSameIssuer('https://accounts.google.com/', 'https://accounts.google.com')).toBe(true)
  })

  it('still distinguishes different hosts and paths', () => {
    expect(isSameIssuer('https://accounts.google.com', 'https://accounts.google.com.evil.example')).toBe(false)
    expect(isSameIssuer('https://auth.example.com/tenant-a', 'https://auth.example.com/tenant-b')).toBe(false)
  })
})

describe('findPreregisteredClient', () => {
  it('finds Google by its issuer, with or without a trailing slash', () => {
    expect(findPreregisteredClient('https://accounts.google.com')?.relayProvider).toBe('google')
    expect(findPreregisteredClient('https://accounts.google.com/')?.relayProvider).toBe('google')
  })

  it('has no client for an issuer the app does not know', () => {
    expect(findPreregisteredClient('https://auth.example.com')).toBeUndefined()
  })

  it('asks Google for offline access on a consent screen, so a refresh token comes back', () => {
    expect(findPreregisteredClient('https://accounts.google.com')?.extraAuthorizationParams).toEqual({
      access_type: 'offline',
      prompt: 'consent',
    })
  })

  it("requests each Google product's documented scopes, not everything the server advertises", () => {
    const google = findPreregisteredClient('https://accounts.google.com')
    const gmail = google?.scopeFor('https://gmailmcp.googleapis.com/mcp/v1')?.split(' ')
    expect(gmail).toContain('https://www.googleapis.com/auth/gmail.modify')
    expect(gmail).not.toContain('https://mail.google.com/')
    expect(google?.scopeFor('https://calendarmcp.googleapis.com/mcp/v1')).toContain(
      'https://www.googleapis.com/auth/calendar.events',
    )
  })

  it('falls back to the advertised scopes for a Google host without a documented set', () => {
    const google = findPreregisteredClient('https://accounts.google.com')
    expect(google?.scopeFor('https://chatmcp.googleapis.com/mcp/v1')).toBeUndefined()
  })
})
