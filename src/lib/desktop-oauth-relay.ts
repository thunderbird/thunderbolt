/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isTauri } from '@/lib/platform'

/** The native listener's ports (`OAUTH_PORTS` in src-tauri/src/commands.rs). */
const loopbackPorts = ['17421', '17422', '17423']

/** Random states are UUIDs or base64url, which never contain a dot, so this prefix is unambiguous. */
const relayStatePattern = /^loopback\.(\d+)\.[\w-]+$/

/**
 * Builds a desktop OAuth state that names the loopback port, so the hosted callback page can hand
 * the response to this device's listener.
 */
export const createDesktopRelayState = (port: number, nonce: string): string => `loopback.${port}.${nonce}`

/**
 * Returns the loopback URL that receives a relayed desktop callback, with the query unchanged, or
 * null when the callback belongs to another flow. Only the native listener's ports can be targets.
 */
export const getDesktopRelayUrl = (search: string): string | null => {
  const states = new URLSearchParams(search).getAll('state')
  const port = states.length === 1 ? relayStatePattern.exec(states[0])?.[1] : undefined
  if (!port || !loopbackPorts.includes(port)) {
    return null
  }
  const url = new URL(`http://localhost:${port}/`)
  url.search = search
  return url.href
}

/**
 * Forwards a desktop relay callback to its loopback listener at boot, before storage, analytics or
 * React start, so a browser that blocks storage can still finish desktop sign-in and the code never
 * reaches the analytics SDK. Returns true when the page is navigating away.
 */
export const handleDesktopOAuthRelay = (): boolean => {
  if (isTauri() || window.location.pathname !== '/oauth/callback') {
    return false
  }
  const relayUrl = getDesktopRelayUrl(window.location.search)
  if (!relayUrl) {
    return false
  }
  window.location.replace(relayUrl)
  return true
}
