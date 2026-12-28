/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { espErrorCodes, espLimits, espProtocolMarker } from '@shared/embedded-surface-protocol'
import {
  artifactCsp,
  artifactRuntimeErrorParamsSchema,
  artifactSizeParamsSchema,
  formatHarnessError,
  wrapArtifactHtml,
  wrapArtifactPreviewHtml,
} from './harness'

describe('wrapArtifactHtml', () => {
  it('injects the policy and harness before the agent content, after the doctype', () => {
    const html = '<!doctype html><html><head><title>T</title></head><body>x</body></html>'
    const wrapped = wrapArtifactHtml(html, 'nonce-1', 'session-1')
    expect(wrapped).toContain('"nonce-1"')
    expect(wrapped.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true)
    // The harness must precede the agent's own content so it wins the listener race.
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<title>'))
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<html>'))
  })

  it('keeps a leading comment ahead of the doctype so the document does not fall into quirks mode', () => {
    const wrapped = wrapArtifactHtml('<!-- made by a model -->\n<!DOCTYPE html><p>x</p>', 'n', 'session-1')
    expect(wrapped.startsWith('<!-- made by a model -->\n<!DOCTYPE html><meta')).toBe(true)
  })

  it.each([
    [
      'a script ahead of <head>',
      '<html><script>window.ran = 1</script><head></head><body></body></html>',
      '<script>window.ran',
    ],
    ['a <head> hidden in a comment', '<!--<head>--><script>window.ran = 1</script>', '<script>window.ran'],
    ['a <head> hidden in a textarea', '<textarea hidden><head></textarea><script>window.ran = 1</script>', '<textarea'],
    ['an abruptly closed comment', '<!--><script>window.ran = 1</script>-->', '<script>window.ran'],
    ['a comment closed with --!>', '<!-- x --!><script>window.ran = 1</script>', '<script>window.ran'],
  ])('puts the policy before %s', (_name, html, agentContent) => {
    const wrapped = wrapArtifactHtml(html, 'n', 'session-1')
    expect(wrapped.indexOf(artifactCsp)).toBeGreaterThanOrEqual(0)
    expect(wrapped.indexOf(artifactCsp)).toBeLessThan(wrapped.indexOf(agentContent))
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf(agentContent))
  })

  it('does not treat a header element as the start of the document', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><html><body><header>hi</header></body></html>', 'n', 'session-1')
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<body>'))
  })

  it('injects after the doctype when there is no <html>/<head>', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><p>hi</p>', 'n', 'session-1')
    expect(wrapped.toLowerCase().indexOf('<!doctype')).toBe(0)
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<p>'))
  })

  it('prepends the harness for a bare fragment', () => {
    const wrapped = wrapArtifactHtml('<div>hi</div>', 'n', 'session-1')
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<div>'))
  })

  it('injects the offline CSP meta tag into every artifact', () => {
    expect(artifactCsp).toContain("default-src 'none'")
    const wrapped = wrapArtifactHtml('<div>hi</div>', 'n', 'session-1')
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
    expect(formatHarnessError({ reason, message: 'boom' })).toBe(`${label}: boom`)
  })
})

describe('artifactRuntimeErrorParamsSchema', () => {
  it('extends the core error params with a reason', () => {
    expect(artifactRuntimeErrorParamsSchema.parse({ reason: 'handler', message: 'boom' })).toEqual({
      reason: 'handler',
      message: 'boom',
    })
  })

  it('clamps an oversized message while preserving the error', () => {
    const parsed = artifactRuntimeErrorParamsSchema.parse({
      reason: 'exception',
      message: 'x'.repeat(espLimits.runtimeError + 1),
    })
    expect(parsed.message).toHaveLength(espLimits.runtimeError)
  })

  it('reads an unknown reason as an exception rather than dropping the error', () => {
    expect(artifactRuntimeErrorParamsSchema.parse({ reason: 'weird', message: 'boom' }).reason).toBe('exception')
  })

  it('rejects an empty message', () => {
    expect(artifactRuntimeErrorParamsSchema.safeParse({ reason: 'exception', message: '' }).success).toBe(false)
  })
})

describe('artifactSizeParamsSchema', () => {
  it('accepts a finite height and rejects the rest', () => {
    expect(artifactSizeParamsSchema.parse({ height: 120 })).toEqual({ height: 120 })
    for (const params of [{ height: Infinity }, { height: NaN }, { height: '120' }, {}]) {
      expect(artifactSizeParamsSchema.safeParse(params).success).toBe(false)
    }
  })
})

type FakePort = { onmessage: ((event: { data: unknown }) => void) | null; sent: unknown[]; closed: boolean }

const envelope = { jsonrpc: '2.0', protocol: espProtocolMarker, sessionId: 'session-1' } as const

/** Run the injected guest script against fake browser globals and return its port. */
const runGuestScript = (handlers: Record<string, (params: unknown) => unknown>) => {
  const wrapped = wrapArtifactHtml('<p>x</p>', 'nonce-1', 'session-1')
  const source = /<script>([\s\S]*?)<\/script\s*>/i.exec(wrapped)![1]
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
  const parentPosts: unknown[] = []
  const listeners: Record<string, (event: unknown) => void> = {}
  const documentListeners: Record<string, (event: unknown) => void> = {}
  const fakeWindow = {
    __artifactHandlers: handlers,
    parent: {},
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners[type] = listener
    },
  }
  new Function('window', 'document', 'parent', 'MessageChannel', 'requestAnimationFrame', source)(
    fakeWindow,
    {
      body: null,
      documentElement: null,
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        documentListeners[type] = listener
      },
    },
    { postMessage: (...args: unknown[]) => parentPosts.push(args) },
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
  /** Skips the handshake request every document sends first. */
  const afterHandshake = () => port1.sent.slice(1)
  return { port1, send, parentPosts, listeners, documentListeners, afterHandshake }
}

describe('guest link clicks', () => {
  type FakeAnchor = {
    href: string
    protocol: string
    hasAttribute: (name: string) => boolean
    getAttribute: (name: string) => string
  }
  const anchor = (href: string, attributes: string[] = [], raw?: string): FakeAnchor => {
    const url = new URL(href)
    return {
      href,
      protocol: url.protocol,
      hasAttribute: (name) => attributes.includes(name),
      getAttribute: () => raw ?? href,
    }
  }
  const click = (target: FakeAnchor | null, extra: Record<string, unknown> = {}) => {
    const guest = runGuestScript({})
    const event = {
      isTrusted: true,
      defaultPrevented: false,
      button: 0,
      preventDefault: mock(() => {}),
      target: { closest: () => target },
      ...extra,
    }
    guest.documentListeners.click(event)
    return { event, sent: guest.afterHandshake() }
  }

  it('hands a clicked web link to the host instead of following it', () => {
    const { event, sent } = click(anchor('https://example.com/a'))
    expect(event.preventDefault).toHaveBeenCalled()
    expect(sent).toEqual([
      { ...envelope, method: 'ui/notifications/open-link', params: { url: 'https://example.com/a' } },
    ])
  })

  it.each([
    ['a script-made click', anchor('https://example.com/a'), { isTrusted: false }],
    ['a click a page handler already used', anchor('https://example.com/a'), { defaultPrevented: true }],
    ['a non-primary click', anchor('https://example.com/a'), { button: 1 }],
    ['a modifier click', anchor('https://example.com/a'), { metaKey: true }],
    ['a download link', anchor('https://example.com/a.zip', ['download']), {}],
    ['an in-page anchor, which a srcdoc frame resolves against the host', anchor('https://host.test/#s', [], '#s'), {}],
    ['a non-web link', anchor('mailto:a@example.com'), {}],
    ['a click that is not on a link', null, {}],
  ])('leaves %s alone', (_name, target, extra) => {
    const { event, sent } = click(target, extra)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('listens after the page and the picker, in the bubble phase', () => {
    const wrapped = wrapArtifactHtml('<p>x</p>', 'n', 'session-1')
    expect(wrapped).toMatch(/'click', function \(e\) \{[\s\S]*\}, false\);/)
  })
})

describe('guest handshake', () => {
  it('transfers its port with the render nonce, then sends ui/initialize as its first request', () => {
    const { port1, parentPosts } = runGuestScript({})
    expect(parentPosts).toEqual([[{ artifactNonce: 'nonce-1', type: 'artifact-connect' }, '*', [{}]]])
    expect(port1.sent).toEqual([
      {
        ...envelope,
        id: 1,
        method: 'ui/initialize',
        params: {
          protocolVersion: 1,
          surface: 'artifact',
          name: 'HTML artifact',
          runtime: { name: 'thunderbolt-artifact-harness', version: '1' },
          capabilities: { errors: true },
        },
      },
    ])
  })

  it('signals disconnect on pagehide with a transport control message, not an ESP notification', () => {
    const { port1, listeners } = runGuestScript({})
    listeners.pagehide({})
    expect(port1.sent.at(-1)).toEqual({ type: 'artifact-disconnect' })
    expect(port1.closed).toBe(true)
  })

  it('sends no render nonce over the port', () => {
    const { port1 } = runGuestScript({})
    expect(JSON.stringify(port1.sent)).not.toContain('nonce-1')
  })
})

describe('guest request dispatch', () => {
  const invalidRequest = (id: number) => ({
    ...envelope,
    id,
    error: { code: espErrorCodes.invalidRequest, message: 'Invalid Request' },
  })

  it('answers a known method with a result', async () => {
    const { send, afterHandshake } = runGuestScript({ 'page/snapshot': (params) => ({ echoed: params }) })
    await send({ ...envelope, id: 1, method: 'page/snapshot', params: { a: 1 } })
    expect(afterHandshake()).toEqual([{ ...envelope, id: 1, result: { echoed: { a: 1 } } }])
  })

  it('answers an unknown method with methodNotFound, including inherited object keys', async () => {
    const { send, afterHandshake } = runGuestScript({})
    await send({ ...envelope, id: 2, method: 'page/nope' })
    await send({ ...envelope, id: 3, method: 'constructor' })
    const notFound = { code: espErrorCodes.methodNotFound, message: 'Method not found' }
    expect(afterHandshake()).toEqual([
      { ...envelope, id: 2, error: notFound },
      { ...envelope, id: 3, error: notFound },
    ])
  })

  it('answers a malformed request with invalidRequest only when it carries a usable id', async () => {
    const { send, afterHandshake } = runGuestScript({})
    await send({ ...envelope, jsonrpc: '1.0', id: 4, method: 'page/snapshot' })
    await send({ ...envelope, id: 5 })
    await send({ ...envelope, id: 'x', method: 'page/snapshot' })
    expect(afterHandshake()).toEqual([invalidRequest(4), invalidRequest(5)])
  })

  it('ignores anything outside the ESP envelope or this session', async () => {
    const { send, afterHandshake } = runGuestScript({ 'page/snapshot': () => 1 })
    await send('not an object')
    await send({ jsonrpc: '2.0', id: 1, method: 'page/snapshot' })
    await send({ ...envelope, sessionId: 'previous-document', id: 2, method: 'page/snapshot' })
    await send({ ...envelope, sessionId: undefined, id: 3, method: 'page/snapshot' })
    expect(afterHandshake()).toEqual([])
  })

  it('does not answer a reply, such as the result of ui/initialize', async () => {
    const { send, afterHandshake } = runGuestScript({})
    await send({ ...envelope, id: 1, result: { sessionId: 'session-1' } })
    expect(afterHandshake()).toEqual([])
  })

  it('answers a throwing handler with internalError and reports it as a handler error', async () => {
    const { send, afterHandshake } = runGuestScript({
      'page/action': () => {
        throw new Error('boom')
      },
    })
    await send({ ...envelope, id: 6, method: 'page/action', params: {} })
    expect(afterHandshake()).toEqual([
      { ...envelope, method: 'ui/notifications/error', params: { reason: 'handler', message: 'boom' } },
      { ...envelope, id: 6, error: { code: espErrorCodes.internalError, message: 'boom' } },
    ])
  })

  it('does not answer a notification', async () => {
    const { send, afterHandshake } = runGuestScript({ 'page/snapshot': () => 1 })
    await send({ ...envelope, method: 'page/snapshot' })
    expect(afterHandshake()).toEqual([])
  })
})
