/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { createDesktopRelayState, getDesktopRelayUrl, handleDesktopOAuthRelay } from './desktop-oauth-relay'

describe('desktop OAuth relay', () => {
  it.each([17421, 17422, 17423])('forwards a callback for port %d with its query unchanged', (port) => {
    const search = `?code=abc&state=${createDesktopRelayState(port, 'n0-nce_x')}&iss=https%3A%2F%2Fapi.example`
    expect(getDesktopRelayUrl(search)).toBe(`http://localhost:${port}/${search}`)
  })

  it('forwards provider errors, including their description', () => {
    const search = '?error=access_denied&error_description=User+denied&state=loopback.17421.nonce'
    expect(getDesktopRelayUrl(search)).toBe(`http://localhost:17421/${search}`)
  })

  it.each([
    ['no state', '?code=abc'],
    ['an error without state', '?error=access_denied'],
    ['a UUID state', '?code=abc&state=0b6f1c9e-2a4d-4f7e-9c3b-1d2e3f4a5b6c'],
    ['a base64url state', '?code=abc&state=Zm9vYmFyLWJhel9xdXg'],
    ['an unregistered port', '?code=abc&state=loopback.8080.nonce'],
    ['a port next to the range', '?code=abc&state=loopback.17424.nonce'],
    ['a port with leading zeros', '?code=abc&state=loopback.017421.nonce'],
    ['a missing nonce', '?code=abc&state=loopback.17421.'],
    ['a host in place of the port', '?code=abc&state=loopback.evil.example.nonce'],
    ['a nonce with URL characters', '?code=abc&state=loopback.17421.x%2F%40evil.example'],
    ['a duplicated state', '?code=abc&state=loopback.17421.a&state=loopback.17422.b'],
  ])('leaves a callback with %s to the app', (_, search) => {
    expect(getDesktopRelayUrl(search)).toBeNull()
  })
})

describe('desktop OAuth relay at boot', () => {
  const originalLocation = window.location
  const replace = mock((_url: string) => {})
  const visit = (pathname: string, search: string) => {
    replace.mockClear()
    Object.defineProperty(window, 'location', {
      value: { ...originalLocation, pathname, search, replace },
      writable: true,
      configurable: true,
    })
  }

  afterEach(() => {
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true })
  })

  it('leaves for the loopback listener without touching browser storage', () => {
    const storage = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('Storage is disabled', 'SecurityError')
      },
    })
    try {
      visit('/oauth/callback', '?code=abc&state=loopback.17421.nonce')
      expect(handleDesktopOAuthRelay()).toBe(true)
      expect(replace).toHaveBeenCalledWith('http://localhost:17421/?code=abc&state=loopback.17421.nonce')
    } finally {
      if (storage) {
        Object.defineProperty(window, 'localStorage', storage)
      }
    }
  })

  it.each([
    ['another callback on the same route', '/oauth/callback', '?code=abc&state=mcp-nonce'],
    ['a relay state on another route', '/oauth/tinfoil', '?code=abc&state=loopback.17421.nonce'],
  ])('lets the app handle %s', (_, pathname, search) => {
    visit(pathname, search)
    expect(handleDesktopOAuthRelay()).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })
})
