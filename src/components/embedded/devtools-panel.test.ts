/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import type { EspTrafficRecord } from './surface-inspector'

const extension = join(import.meta.dir, '../../../devtools-extension')
const envelope = { jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface' }

/** What the page holds in `window.__thunderboltEspTraffic`; the panel reads it with `inspectedWindow.eval`. */
let buffer: EspTrafficRecord[]
let tick: () => Promise<void>
let exceptionInfo: unknown
const original = {
  requestAnimationFrame: globalThis.requestAnimationFrame,
  setInterval: globalThis.setInterval,
}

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

/** Evaluates the panel's expression against a stand-in `window` holding `buffer`, so the cursor filter is the real one. */
const evaluateInPage = (expression: string) =>
  new Function('window', `return ${expression}`)({ __thunderboltEspTraffic: buffer })

/** `inspectedWindow.eval` in Firefox's form (a Promise of `[result, exception]`) or Chrome's (a callback). */
const devtoolsApi = (promises: boolean) => ({
  devtools: {
    inspectedWindow: {
      eval: (expression: string, done?: (result: unknown, exception?: unknown) => void) => {
        const result = evaluateInPage(expression)
        if (promises) {
          return Promise.resolve([result, exceptionInfo])
        }
        done?.(result, exceptionInfo)
      },
    },
  },
})

/**
 * Loads the real panel page and script against a stubbed extension API, as devtools would. `eval` evaluates the
 * panel's expression against a stand-in `window` holding `buffer`, so the cursor filter is the real one.
 */
const openPanel = async ({ promiseApi = false } = {}) => {
  // The page's markup without its scripts: the test loads panel.js itself, against the stubbed API.
  const page = new DOMParser().parseFromString(readFileSync(join(extension, 'panel.html'), 'utf8'), 'text/html')
  page.querySelectorAll('script').forEach((script) => script.remove())
  document.body.innerHTML = page.body.innerHTML
  let intervalCallback: () => unknown = () => {}
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => {
      callback()
      return 0
    },
    setInterval: (callback: () => unknown) => {
      intervalCallback = callback
      return 0
    },
    ...(promiseApi ? { browser: devtoolsApi(true) } : { browser: undefined, chrome: devtoolsApi(false) }),
  })
  new Function(readFileSync(join(extension, 'panel.js'), 'utf8'))()
  tick = async () => {
    await intervalCallback()
  }
  await tick()
}

/** The page publishes a message, and the panel's next poll picks it up. */
const publish = async (entry: EspTrafficRecord) => {
  buffer.push(entry)
  await tick()
}
const rows = () => [...document.querySelectorAll('#rows tr')]
const rowText = () => rows().map((row) => row.textContent)
const click = (id: string) => (document.getElementById(id) as HTMLElement).click()
const type = (text: string) => {
  const input = document.getElementById('filter') as HTMLInputElement
  input.value = text
  input.dispatchEvent(new Event('input'))
}

beforeEach(() => {
  buffer = []
  exceptionInfo = undefined
  seq = 0
})
afterEach(() => {
  document.body.innerHTML = ''
  Reflect.deleteProperty(globalThis, 'browser')
  Reflect.deleteProperty(globalThis, 'chrome')
  Object.assign(globalThis, original)
})

describe('ESP devtools panel', () => {
  it('lists what the page already holds, then each new message once', async () => {
    buffer = [request(1, 'ui/initialize')]
    await openPanel()
    expect(rows()).toHaveLength(1)
    await tick()
    expect(rows()).toHaveLength(1)
    await publish(request(2, 'page/snapshot'))
    expect(rows()).toHaveLength(2)
    expect(rows()[1].textContent).toContain('page/snapshot')
  })

  it("reads the buffer through Firefox's promise form of eval", async () => {
    buffer = [request(1, 'ui/initialize')]
    await openPanel({ promiseApi: true })
    expect(rows()).toHaveLength(1)
    await publish(request(2, 'page/snapshot'))
    expect(rows()).toHaveLength(2)
    exceptionInfo = { isException: true }
    await publish(request(3, 'page/action'))
    expect(rows()).toHaveLength(2)
  })

  it("never lets a page's values become code in a later eval", async () => {
    const hostile = record({ message: { ...envelope, id: 1, method: 'page/snapshot' } })
    // A string `seq` would be spliced into the next expression if it were accepted as a cursor.
    buffer = [{ ...hostile, seq: '0)), globalThis.pwned = true, ((0' as unknown as number }, request(2, 'page/action')]
    await openPanel()
    await tick()
    await tick()
    expect((globalThis as { pwned?: boolean }).pwned).toBeUndefined()
    expect(rows()).toHaveLength(1)
    expect(rows()[0].textContent).toContain('page/action')
  })

  it('does not list a message twice when a poll is still running as the next tick fires', async () => {
    buffer = [request(1, 'page/snapshot')]
    await openPanel()
    // The first poll was awaited, so start two at once to model an eval slower than the interval.
    buffer.push(request(2, 'page/action'))
    await Promise.all([tick(), tick()])
    expect(rows()).toHaveLength(2)
  })

  it('treats a successful eval that carries an info object as success, and a flagged exception as no data', async () => {
    buffer = [request(1, 'page/snapshot')]
    exceptionInfo = {}
    await openPanel()
    expect(rows()).toHaveLength(1)
    exceptionInfo = { isException: true }
    await publish(request(2, 'page/action'))
    expect(rows()).toHaveLength(1)
    exceptionInfo = undefined
    await tick()
    expect(rows()).toHaveLength(2)
  })

  it('shows the messages of a reloaded app even though its sequence numbers start over', async () => {
    await openPanel()
    await publish(record({ seq: 1, pageLoad: 'load-a', message: { ...envelope, id: 1, method: 'page/snapshot' } }))
    buffer = [record({ seq: 1, pageLoad: 'load-b', message: { ...envelope, id: 1, method: 'page/action' } })]
    await tick()
    expect(rowText().join('|')).toContain('page/snapshot')
    expect(rowText().join('|')).toContain('page/action')
  })

  it('times a reply against its request and flags an error', async () => {
    await openPanel()
    await publish(request(3, 'page/snapshot', 5_000))
    await publish(reply(3, 5_250))
    await publish(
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

  it('filters, selects, pauses until resumed, and clears', async () => {
    await openPanel()
    await publish(request(1, 'page/snapshot'))
    await publish(request(2, 'page/action'))
    type('action')
    expect(rows()).toHaveLength(1)
    type('')
    rows()[0].dispatchEvent(new Event('click'))
    expect(document.getElementById('detail')?.textContent).toContain('"method": "page/snapshot"')

    click('pause')
    await publish(request(3, 'page/picker'))
    expect(rows()).toHaveLength(2)
    click('pause')
    await tick()
    expect(rows()).toHaveLength(3)

    click('clear')
    expect(rows()).toHaveLength(0)
    expect(document.getElementById('detail')?.textContent).toBe('Select a message.')
    await tick()
    expect(rows()).toHaveLength(0)
  })

  it('holds a bounded history and renders a burst once', async () => {
    await openPanel()
    // Hold the frame callbacks, as a browser does during a burst, so the table is rebuilt once at the end.
    const frames: (() => void)[] = []
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => frames.push(() => callback(0))
    buffer = Array.from({ length: 2_100 }, (_, index) => request(index + 1, 'page/snapshot'))
    await tick()
    expect(frames).toHaveLength(1)
    frames[0]()
    expect(rows()).toHaveLength(2_000)
    expect(document.getElementById('count')?.textContent).toBe('2000 / 2000')
  })

  it('renders payload text as text, never as markup', async () => {
    await openPanel()
    await publish(request(1, '<img src=x onerror=alert(1)>'))
    expect(document.querySelector('#rows img')).toBeNull()
  })
})
