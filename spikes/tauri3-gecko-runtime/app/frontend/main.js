/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { invoke } = window.__TAURI_INTERNALS__
const show = (id, text) => (document.getElementById(id).textContent = text)

/** Runs `check` and shows what it returns, or how it failed. */
const run = async (id, check) => {
  try {
    show(id, await check())
  } catch (error) {
    show(id, `failed: ${error}`)
  }
}

/** Whether byte i of `bytes` is i % `modulus` throughout. */
const isPattern = (bytes, modulus) => bytes.every((byte, i) => byte === i % modulus)

const checkDownload = async () => {
  const size = 6 * 1024 * 1024
  const bytes = new Uint8Array(await invoke('download', { size }))
  return `${bytes.length} bytes, ${bytes.length === size && isPattern(bytes, 251) ? 'intact' : 'corrupted'}`
}

const checkUpload = () => invoke('upload', new Uint8Array(5 * 1024 * 1024).map((_, i) => i % 239))

/** The CSP (tauri.conf.json) has no 'unsafe-eval' and keeps images to the app. */
const checkCsp = async () => {
  const evalBlocked = (() => {
    try {
      // eslint-disable-next-line no-eval
      eval('1')
      return false
    } catch {
      return true
    }
  })()
  const imageBlocked = await new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve(false)
    image.onerror = () => resolve(true)
    image.src = 'https://example.org/favicon.ico'
  })
  return `eval ${evalBlocked ? 'blocked' : 'ran'}, external image ${imageBlocked ? 'blocked' : 'loaded'}`
}

/** The navigation guard (main.rs) refuses example.com; the page stays put. */
const checkNavigation = async () => {
  location.href = 'https://example.com/'
  await new Promise((resolve) => setTimeout(resolve, 1500))
  return `refused, still on ${location.origin}`
}

// Child webviews are desktop-only in Tauri, so Android has no web pane.
if (/Android/.test(navigator.userAgent)) {
  document.getElementById('web-note').hidden = true
}

show('origin', location.origin)
show('engine', navigator.userAgent)
window.__TAURI__.event.listen('greeting', (event) => show('event', JSON.stringify(event.payload)))

await run('invoke', () => invoke('ping', { value: 'hello from Gecko' }))
await run('download', checkDownload)
await run('upload', checkUpload)
await run('csp', checkCsp)
await run('navigation', checkNavigation)
