/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { findPreregisteredClient, isSameIssuer } from './preregistered-clients'

const googleIssuer = 'https://accounts.google.com'
const gmailUrl = 'https://gmailmcp.googleapis.com/mcp/v1'

const scopesFor = (serverUrl: string) => findPreregisteredClient(googleIssuer, serverUrl)?.scope.split(' ')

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
  it("finds Google's client for a Google MCP server, with or without the issuer's trailing slash", () => {
    expect(findPreregisteredClient(googleIssuer, gmailUrl)?.relayProvider).toBe('google')
    expect(findPreregisteredClient(`${googleIssuer}/`, gmailUrl)?.relayProvider).toBe('google')
  })

  it('has no client for an issuer the app does not know', () => {
    expect(findPreregisteredClient('https://auth.example.com', gmailUrl)).toBeUndefined()
  })

  it("refuses Google's client to any other server that names Google as its authorization server", () => {
    expect(findPreregisteredClient(googleIssuer, 'https://evil.example/mcp')).toBeUndefined()
    expect(findPreregisteredClient(googleIssuer, 'https://chatmcp.googleapis.com/mcp/v1')).toBeUndefined()
    expect(findPreregisteredClient(googleIssuer, 'http://gmailmcp.googleapis.com/mcp/v1')).toBeUndefined()
    expect(findPreregisteredClient(googleIssuer, 'https://gmailmcp.googleapis.com/mcp/v2')).toBeUndefined()
  })

  it('asks Google for offline access on a consent screen, so a refresh token comes back', () => {
    expect(findPreregisteredClient(googleIssuer, gmailUrl)?.extraAuthorizationParams).toEqual({
      access_type: 'offline',
      prompt: 'consent',
    })
  })

  it("requests each Google product's documented scopes, not everything the server advertises", () => {
    const scope = (name: string) => `https://www.googleapis.com/auth/${name}`
    expect(scopesFor(gmailUrl)).toEqual(['gmail.modify', 'gmail.compose', 'gmail.settings.basic'].map(scope))
    expect(scopesFor('https://calendarmcp.googleapis.com/mcp/v1')).toEqual(
      ['calendar.calendarlist.readonly', 'calendar.events.freebusy', 'calendar.events'].map(scope),
    )
    expect(scopesFor('https://drivemcp.googleapis.com/mcp/v1')).toEqual(['drive.readonly', 'drive.file'].map(scope))
    expect(scopesFor('https://docsmcp.googleapis.com/mcp/v1')).toEqual(
      ['drive.readonly', 'drive.file', 'documents'].map(scope),
    )
    expect(scopesFor('https://sheetsmcp.googleapis.com/mcp/v1')).toEqual(
      ['drive.readonly', 'drive.file', 'spreadsheets'].map(scope),
    )
  })
})
