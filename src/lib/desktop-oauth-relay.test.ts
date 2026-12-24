/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDesktopRelayState } from './desktop-oauth-relay'

const indexHtml = readFileSync(join(import.meta.dir, '..', '..', 'index.html'), 'utf8')
const page = new DOMParser().parseFromString(indexHtml, 'text/html')
const relayElement = [...page.querySelectorAll('script')].find((script) => script.textContent.includes('loopback'))!
const relayScript = relayElement.textContent

/** Runs the index.html relay script against a page URL and reports where it sent the browser. */
const runRelay = (
  pageUrl: string,
  { tauri = false } = {},
): { target: string | null; calls: number; flagged: boolean } => {
  const url = new URL(pageUrl)
  const replaced: string[] = []
  const dataset: Record<string, string> = {}
  const location = { pathname: url.pathname, search: url.search, replace: (to: string) => replaced.push(to) }
  // Runs the shipped inline script as written, with the page globals swapped for fakes.
  new Function('window', 'location', 'document', relayScript)({ isTauri: tauri }, location, {
    documentElement: { dataset },
  })
  return { target: replaced[0] ?? null, calls: replaced.length, flagged: dataset.oauthRelay === 'true' }
}

const callback = (search: string) => `https://app.thunderbolt.io/oauth/callback${search}`

describe('index.html desktop OAuth relay', () => {
  it('is a plain inline script before every other script and link, so it runs first', () => {
    expect(page.querySelector('script, link')?.textContent).toBe(relayScript)
    expect(relayElement.attributes).toHaveLength(0)
  })

  it.each([17421, 17422, 17423])('forwards a callback for port %d with its query unchanged', (port) => {
    const search = `?code=abc&state=${createDesktopRelayState(port, 'n0-nce_x')}&iss=https%3A%2F%2Fapi.example`
    expect(runRelay(callback(search))).toEqual({
      target: `http://localhost:${port}/${search}`,
      calls: 1,
      flagged: true,
    })
  })

  it('forwards provider errors, including their description', () => {
    const search = '?error=access_denied&error_description=User+denied&state=loopback.17421.nonce'
    expect(runRelay(callback(search)).target).toBe(`http://localhost:17421/${search}`)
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
    expect(runRelay(callback(search))).toEqual({ target: null, calls: 0, flagged: false })
  })

  it('leaves a relay state on another route, and every page inside the native app, to the app', () => {
    expect(runRelay('https://app.thunderbolt.io/oauth/tinfoil?code=abc&state=loopback.17421.nonce').calls).toBe(0)
    expect(runRelay(callback('?code=abc&state=loopback.17421.nonce'), { tauri: true }).calls).toBe(0)
  })
})
