/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { openExternalUrl } from './open-external-url'
import { isTauri } from './platform'
import { isContactUrl, isSafeUrl } from './url-utils'

/** The link `event` landed on, unless following it stays inside the app. */
const linkLeavingApp = (event: MouseEvent) => {
  const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]')
  if (!anchor) {
    return null
  }
  const url = new URL(anchor.href)
  // app://, file://, or any origin you own stays inside
  if (url.origin === location.origin || url.protocol === 'app:') {
    return null
  }
  return anchor
}

const handler = async (event: MouseEvent) => {
  if (event.defaultPrevented) {
    return
  }
  const anchor = linkLeavingApp(event)
  if (!anchor) {
    return
  }
  if (isContactUrl(anchor.href) && !isTauri()) {
    return
  }
  event.preventDefault()
  if (!isSafeUrl(anchor.href) && !isContactUrl(anchor.href)) {
    return
  }

  try {
    await openExternalUrl(anchor.href)
  } catch (error) {
    console.error('Failed to open URL externally:', error)
    // There is no dialog to surface an error here, so retry in the app's own
    // webview — but only under Tauri, where the failure came from the OS opener.
    // On web openExternalUrl already called window.open, so retrying it would
    // just repeat the call that threw.
    if (isTauri()) {
      window.open(anchor.href, '_blank', 'noopener,noreferrer')
    }
  }
}

/**
 * A middle click fires `auxclick`, not `click`. The Tauri webview has no tab to open the link in
 * and would load it in place of the app, so the click is dropped there. A browser keeps its own
 * behaviour, and so does the right button, which also fires `auxclick` and opens the context menu.
 */
const middleClickHandler = (event: MouseEvent) => {
  if (event.button !== 1 || !isTauri()) {
    return
  }
  if (linkLeavingApp(event)) {
    event.preventDefault()
  }
}

/**
 * Intercepts clicks on links and opens them in the system's default browser
 * in Tauri, and in a new tab in the browser.
 */
export const initializeLinkInterception = () => {
  document.addEventListener('click', handler)
  document.addEventListener('auxclick', middleClickHandler)

  return () => {
    document.removeEventListener('click', handler)
    document.removeEventListener('auxclick', middleClickHandler)
  }
}
