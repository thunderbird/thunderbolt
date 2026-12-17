/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  artifactCsp,
  artifactRequest,
  formatHarnessError,
  parseHarnessMessage,
  wrapArtifactHtml,
  wrapArtifactPreviewHtml,
} from './harness'

describe('wrapArtifactHtml', () => {
  it('injects the harness at the start of an existing <head>, before agent content', () => {
    const html = '<!doctype html><html><head><title>T</title></head><body>x</body></html>'
    const wrapped = wrapArtifactHtml(html, 'nonce-1')
    expect(wrapped).toContain('"nonce-1"')
    expect(wrapped).toContain('postMessage')
    // Harness must precede the agent's own head content so it wins the listener race.
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<title>'))
    expect(wrapped.indexOf('<head>')).toBeLessThan(wrapped.indexOf('postMessage'))
  })

  it('creates a <head> when the document has none', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><html><body>x</body></html>', 'n')
    expect(wrapped).toContain('<head>')
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<body>'))
  })

  it('does not mistake <header> for <head> (word-boundary match)', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><html><body><header>hi</header></body></html>', 'n')
    expect(wrapped).toContain('<head>')
    // Harness lands in the created <head> before <body>, not spliced inside <header>.
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<body>'))
  })

  it('injects after the doctype when there is no <html>/<head>', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><p>hi</p>', 'n')
    expect(wrapped.toLowerCase().indexOf('<!doctype')).toBe(0)
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<p>'))
  })

  it('prepends the harness for a bare fragment', () => {
    const wrapped = wrapArtifactHtml('<div>hi</div>', 'n')
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<div>'))
  })

  it('injects the offline CSP meta tag into every artifact', () => {
    expect(artifactCsp).toContain("default-src 'none'")
    const wrapped = wrapArtifactHtml('<div>hi</div>', 'n')
    expect(wrapped).toContain('http-equiv="Content-Security-Policy"')
    expect(wrapped).toContain(artifactCsp)
  })

  it('injects the CSP but NOT the harness for the scripts-off streaming preview', () => {
    const wrapped = wrapArtifactPreviewHtml('<!doctype html><html><head></head><body>x</body></html>')
    expect(wrapped).toContain('http-equiv="Content-Security-Policy"')
    expect(wrapped).not.toContain('postMessage')
  })
})

describe('formatHarnessError', () => {
  it.each([
    ['exception', 'Uncaught error'],
    ['unhandled-rejection', 'Unhandled promise rejection'],
    ['handler', 'Error answering a host request'],
  ] as const)('labels %s', (reason, label) => {
    expect(formatHarnessError({ type: 'error', reason, detail: 'boom' })).toBe(`${label}: boom`)
  })
})

describe('parseHarnessMessage', () => {
  it('normalizes each notification', () => {
    expect(parseHarnessMessage({ jsonrpc: '2.0', method: 'esp/ready' })).toEqual({ type: 'ready' })
    expect(parseHarnessMessage({ jsonrpc: '2.0', method: 'esp/disconnect' })).toEqual({ type: 'disconnect' })
    expect(parseHarnessMessage({ jsonrpc: '2.0', method: 'esp/height', params: { height: 120 } })).toEqual({
      type: 'height',
      height: 120,
    })
    expect(
      parseHarnessMessage({
        jsonrpc: '2.0',
        method: 'esp/error',
        params: { reason: 'exception', detail: 'boom' },
      }),
    ).toEqual({ type: 'error', reason: 'exception', detail: 'boom' })
  })

  it('rejects anything that is not JSON-RPC 2.0', () => {
    for (const data of [
      undefined,
      null,
      'esp/ready',
      { method: 'esp/ready' },
      { jsonrpc: '1.0', method: 'esp/ready' },
      { artifactNonce: 'n', type: 'ready' },
    ]) {
      expect(parseHarnessMessage(data)).toBeNull()
    }
  })

  it('clamps oversized diagnostics while preserving the error', () => {
    const data = {
      jsonrpc: '2.0',
      method: 'esp/error',
      params: { reason: 'exception', detail: 'x'.repeat(2_001) },
    }
    const parsed = parseHarnessMessage(data)
    expect(parsed?.type).toBe('error')
    expect(parsed?.type === 'error' && parsed.detail).toHaveLength(2_000)
  })

  it('rejects non-finite heights and non-integer reply ids', () => {
    for (const data of [
      { jsonrpc: '2.0', method: 'esp/height', params: { height: Infinity } },
      { jsonrpc: '2.0', id: 1.5, result: null },
      { jsonrpc: '2.0', id: 1.5, error: { code: -32601, message: 'x' } },
    ]) {
      expect(parseHarnessMessage(data)).toBeNull()
    }
  })

  it('accepts a correlated reply without assuming its method-specific result shape', () => {
    const result = { documentId: 'document', elements: [] }
    expect(parseHarnessMessage({ jsonrpc: '2.0', id: 4, result })).toEqual({ type: 'reply', id: 4, result })
  })

  it('accepts an error reply and requires either a result or an error', () => {
    expect(parseHarnessMessage({ jsonrpc: '2.0', id: 4, error: { code: -32601, message: 'nope' } })).toEqual({
      type: 'reply-error',
      id: 4,
      error: { code: -32601, message: 'nope' },
    })
    expect(parseHarnessMessage({ jsonrpc: '2.0', id: 4 })).toBeNull()
  })

  it('rejects an unknown notification rather than passing it through', () => {
    expect(parseHarnessMessage({ jsonrpc: '2.0', method: 'artifact/something-else' })).toBeNull()
  })
})

/**
 * Correlation, timeouts and always-settling live in the shared request
 * registry and are tested there — what stays here is the envelope this surface
 * puts on the wire.
 */
describe('artifactRequest', () => {
  it('builds a JSON-RPC 2.0 request', () => {
    expect(artifactRequest(7, 'page/action', { type: 'click', x: 1, y: 2 })).toEqual({
      jsonrpc: '2.0',
      id: 7,
      method: 'page/action',
      params: { type: 'click', x: 1, y: 2 },
    })
  })
})

type FakePort = { onmessage: ((event: { data: unknown }) => void) | null; sent: unknown[]; closed: boolean }

/** Run the injected guest script against fake browser globals and return its port. */
const runGuestScript = (handlers: Record<string, (params: unknown) => unknown>) => {
  const wrapped = wrapArtifactHtml('<p>x</p>', 'nonce-1')
  const source = /<script>([\s\S]*?)<\/script>/.exec(wrapped)![1]
  const port1: FakePort = { onmessage: null, sent: [], closed: false }
  const port1Api = {
    get onmessage() {
      return port1.onmessage
    },
    set onmessage(value) {
      port1.onmessage = value
    },
    postMessage: (message: unknown) => port1.sent.push(message),
    close: () => {
      port1.closed = true
    },
  }
  class FakeChannel {
    port1 = port1Api
    port2 = {}
  }
  const fakeWindow = {
    __artifactHandlers: handlers,
    addEventListener: () => {},
  }
  new Function('window', 'document', 'parent', 'MessageChannel', 'requestAnimationFrame', source)(
    fakeWindow,
    { body: null, documentElement: null },
    { postMessage: () => {} },
    FakeChannel,
    () => {},
  )
  const send = async (data: unknown) => {
    port1.onmessage?.({ data })
    // Let the handler's promise chain settle.
    for (let tick = 0; tick < 5; tick++) {
      await Promise.resolve()
    }
  }
  return { port1, send }
}

describe('guest JSON-RPC dispatch', () => {
  it('answers a known method with a result', async () => {
    const { port1, send } = runGuestScript({ 'page/snapshot': (params) => ({ echoed: params }) })
    await send({ jsonrpc: '2.0', id: 1, method: 'page/snapshot', params: { a: 1 } })
    expect(port1.sent).toEqual([{ jsonrpc: '2.0', id: 1, result: { echoed: { a: 1 } } }])
  })

  it('answers an unknown method with -32601, including inherited object keys', async () => {
    const { port1, send } = runGuestScript({})
    await send({ jsonrpc: '2.0', id: 2, method: 'page/nope' })
    await send({ jsonrpc: '2.0', id: 3, method: 'constructor' })
    expect(port1.sent).toEqual([
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found' } },
      { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'Method not found' } },
    ])
  })

  it('answers a malformed message with -32600, echoing the id only when it is valid', async () => {
    const { port1, send } = runGuestScript({})
    await send('not an object')
    await send({ jsonrpc: '1.0', id: 4, method: 'page/snapshot' })
    await send({ jsonrpc: '2.0', id: 5 })
    await send({ jsonrpc: '2.0', id: 'x', method: 'page/snapshot' })
    const invalid = (id: number | null) => ({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } })
    expect(port1.sent).toEqual([invalid(null), invalid(4), invalid(5), invalid(null)])
  })

  it('answers a throwing handler with -32603 and reports it as a handler error', async () => {
    const { port1, send } = runGuestScript({
      'page/action': () => {
        throw new Error('boom')
      },
    })
    await send({ jsonrpc: '2.0', id: 6, method: 'page/action', params: {} })
    expect(port1.sent).toEqual([
      { jsonrpc: '2.0', method: 'esp/error', params: { reason: 'handler', detail: 'boom' } },
      { jsonrpc: '2.0', id: 6, error: { code: -32603, message: 'boom' } },
    ])
  })

  it('does not answer a notification', async () => {
    const { port1, send } = runGuestScript({ 'page/snapshot': () => 1 })
    await send({ jsonrpc: '2.0', method: 'page/snapshot' })
    expect(port1.sent).toEqual([])
  })

  it('sends no render nonce over the port', async () => {
    const { port1, send } = runGuestScript({ 'page/snapshot': () => 1 })
    await send({ jsonrpc: '2.0', id: 1, method: 'page/snapshot' })
    expect(JSON.stringify(port1.sent)).not.toContain('nonce')
  })
})
