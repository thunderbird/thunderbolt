/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { initializeLinkInterception } from './intercept-links'
import * as externalUrl from './open-external-url'
import * as platform from './platform'

/** happy-dom's control API sets the URL. On its default `about:blank`, a `mailto:` link counts as the app's own. */
const setUrl = (url: string) => window.happyDOM?.setURL(url)

/** A link as pdf.js writes one for a file's link annotation: in the app document, with no target. */
const addLink = (href: string) => {
  const anchor = document.createElement('a')
  anchor.href = href
  document.body.append(anchor)
  return anchor
}

const press = (anchor: HTMLAnchorElement, type: 'click' | 'auxclick', button: number) => {
  const event = new MouseEvent(type, { button, bubbles: true, cancelable: true })
  anchor.dispatchEvent(event)
  return event
}

describe('initializeLinkInterception', () => {
  let stopIntercepting: () => void

  beforeEach(() => {
    setUrl('http://tauri.localhost/')
    spyOn(platform, 'isTauri').mockReturnValue(true)
    spyOn(externalUrl, 'openExternalUrl').mockResolvedValue(undefined).mockClear()
    stopIntercepting = initializeLinkInterception()
  })

  afterEach(() => {
    stopIntercepting()
    document.body.replaceChildren()
    mock.restore()
    // The URL is shared by every test in the worker.
    setUrl('about:blank')
  })

  it('opens a clicked external link outside the app', () => {
    const event = press(addLink('https://example.com/report'), 'click', 0)

    expect(event.defaultPrevented).toBe(true)
    expect(externalUrl.openExternalUrl).toHaveBeenCalledWith('https://example.com/report')
  })

  it('keeps a middle-clicked external link out of the Tauri webview', () => {
    for (const href of ['https://example.com/report', 'mailto:someone@example.com']) {
      const event = press(addLink(href), 'auxclick', 1)

      expect(event.defaultPrevented).toBe(true)
    }
    expect(externalUrl.openExternalUrl).not.toHaveBeenCalled()
  })

  it('leaves the right button to the context menu', () => {
    const event = press(addLink('https://example.com/report'), 'auxclick', 2)

    expect(event.defaultPrevented).toBe(false)
  })

  it('leaves a middle click on a link inside the app alone', () => {
    const event = press(addLink('http://tauri.localhost/settings'), 'auxclick', 1)

    expect(event.defaultPrevented).toBe(false)
  })

  it('leaves a middle click to the browser on web', () => {
    spyOn(platform, 'isTauri').mockReturnValue(false)

    const event = press(addLink('https://example.com/report'), 'auxclick', 1)

    expect(event.defaultPrevented).toBe(false)
  })

  it('stops intercepting once cleaned up', () => {
    stopIntercepting()

    const event = press(addLink('https://example.com/report'), 'auxclick', 1)

    expect(event.defaultPrevented).toBe(false)
  })
})
