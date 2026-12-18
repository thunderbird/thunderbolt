/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import type { EspTrafficRecord } from './surface-inspector'

const extension = join(import.meta.dir, '../../../devtools-extension')
const tabId = 7
const envelope = { jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface' }

type Listener = (message: unknown, sender: { tab?: { id: number } }) => void
let listener: Listener
let replay: EspTrafficRecord[]
let finishReplay: () => void

let seq = 0
const record = (overrides: Partial<EspTrafficRecord> & { message: unknown }): EspTrafficRecord => ({
  direction: 'host→guest',
  sessionId: 'session-1',
  surface: 'artifact',
  at: 1_000 + seq,
  seq: ++seq,
  pageLoad: 'load-a',
  ...overrides,
})
const request = (id: number, method: string, at = 1_000) =>
  record({ at, message: { ...envelope, id, method, params: {} } })
const reply = (id: number, at: number) =>
  record({ direction: 'guest→host', at, message: { ...envelope, id, result: { ok: true } } })

/** Loads the real panel page and script against a stubbed extension API, as devtools would. */
const openPanel = (deferReplay = false) => {
  const html = readFileSync(join(extension, 'panel.html'), 'utf8')
  document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script'))
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => {
      callback()
      return 0
    },
    browser: {
      devtools: {
        inspectedWindow: {
          tabId,
          eval: (_expression: string, done: (result: string) => void) => {
            if (deferReplay) {
              finishReplay = () => done(JSON.stringify(replay))
              return
            }
            done(JSON.stringify(replay))
          },
        },
      },
      runtime: { onMessage: { addListener: (next: Listener) => (listener = next) } },
    },
  })
  new Function(readFileSync(join(extension, 'panel.js'), 'utf8'))()
}

const live = (entry: EspTrafficRecord, from = tabId) =>
  listener({ type: 'esp-traffic', record: entry }, { tab: { id: from } })
const rows = () => [...document.querySelectorAll('#rows tr')]
const rowText = () => rows().map((row) => row.textContent)
const click = (id: string) => (document.getElementById(id) as HTMLElement).click()
const type = (text: string) => {
  const input = document.getElementById('filter') as HTMLInputElement
  input.value = text
  input.dispatchEvent(new Event('input'))
}

beforeEach(() => {
  replay = []
  seq = 0
})
afterEach(() => {
  document.body.innerHTML = ''
  Reflect.deleteProperty(globalThis, 'browser')
})

describe('ESP devtools panel', () => {
  it('lists traffic from before it opened, then live traffic, without repeating a message', () => {
    const first = request(1, 'ui/initialize')
    replay = [first]
    openPanel()
    expect(rows()).toHaveLength(1)
    live(first)
    live(request(2, 'page/snapshot'))
    expect(rows()).toHaveLength(2)
    expect(rows()[1].textContent).toContain('page/snapshot')
  })

  it('ignores traffic from another tab', () => {
    openPanel()
    live(request(1, 'page/snapshot'), tabId + 1)
    expect(rows()).toHaveLength(0)
  })

  it('shows the messages of a reloaded app even though its sequence numbers start over', () => {
    openPanel()
    live(record({ seq: 1, pageLoad: 'load-a', message: { ...envelope, id: 1, method: 'page/snapshot' } }))
    live(record({ seq: 1, pageLoad: 'load-b', message: { ...envelope, id: 1, method: 'page/action' } }))
    expect(rowText().join('|')).toContain('page/snapshot')
    expect(rowText().join('|')).toContain('page/action')
  })

  it('times a reply against its request and flags an error', () => {
    openPanel()
    live(request(3, 'page/snapshot', 5_000))
    live(reply(3, 5_250))
    live(
      record({
        direction: 'guest→host',
        at: 5_300,
        message: { ...envelope, id: 4, error: { code: -32603, message: 'boom' } },
      }),
    )
    expect(rows()[1].textContent).toContain('250 ms')
    expect(rows()[2].className).toContain('failure')
    expect(rows()[2].textContent).toContain('boom')
  })

  it('times a live reply whose request only arrives with the replay', () => {
    const asked = request(9, 'page/snapshot', 2_000)
    replay = [asked]
    openPanel(true)
    live(reply(9, 2_400))
    expect(rows()[0].textContent).not.toContain('ms')
    finishReplay()
    expect(rows()).toHaveLength(2)
    expect(rows()[1].textContent).toContain('400 ms')
  })

  it('filters, pauses, clears and shows the selected message', () => {
    openPanel()
    live(request(1, 'page/snapshot'))
    live(request(2, 'page/action'))
    type('action')
    expect(rows()).toHaveLength(1)
    type('')
    rows()[0].dispatchEvent(new Event('click'))
    expect(document.getElementById('detail')?.textContent).toContain('"method": "page/snapshot"')

    click('pause')
    live(request(3, 'page/picker'))
    expect(rows()).toHaveLength(2)
    click('pause')
    live(request(3, 'page/picker'))
    expect(rows()).toHaveLength(3)

    click('clear')
    expect(rows()).toHaveLength(0)
    expect(document.getElementById('detail')?.textContent).toBe('Select a message.')
  })

  it('holds a bounded history and renders a burst once', () => {
    openPanel()
    // Hold the frame callbacks, as a browser does during a burst, so the table is rebuilt once at the end.
    const frames: (() => void)[] = []
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => frames.push(() => callback(0))
    for (let id = 1; id <= 2_100; id += 1) {
      live(request(id, 'page/snapshot'))
    }
    expect(frames).toHaveLength(1)
    frames[0]()
    expect(rows()).toHaveLength(2_000)
    expect(document.getElementById('count')?.textContent).toBe('2000 / 2000')
  })

  it('renders payload text as text, never as markup', () => {
    openPanel()
    live(request(1, '<img src=x onerror=alert(1)>'))
    expect(document.querySelector('#rows img')).toBeNull()
  })
})
