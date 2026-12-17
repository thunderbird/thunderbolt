/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { describe, expect, it, mock, spyOn } from 'bun:test'
import { createArtifactTransport } from './transport'

const nonce = 'original-document'
const message = { jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface', method: 'ui/notifications/error' }
const connectData = (artifactNonce = nonce) => ({ artifactNonce, type: 'artifact-connect' })

const subscribe = (getFrameWindow: () => Window | null) => {
  const transport = createArtifactTransport({ getFrameWindow, nonce })
  const listener = { onMessage: mock((_data: unknown) => {}), onClose: mock(() => {}) }
  const unsubscribe = transport.subscribe(listener)
  return { transport, listener, unsubscribe }
}

const connect = (source: Window | null, port: MessagePort[], data: unknown = connectData()) =>
  window.dispatchEvent(new MessageEvent('message', { source, data, ports: port }))

describe('artifact transport', () => {
  it('binds only the matching non-null frame, nonce and exactly one transferred port', () => {
    const frameWindow = {} as Window
    const { transport, listener, unsubscribe } = subscribe(() => frameWindow)
    const ports = new MessageChannel()
    const post = spyOn(ports.port1, 'postMessage')
    for (const [source, data, transferred] of [
      [window, connectData(), [ports.port1]],
      [null, connectData(), [ports.port1]],
      [frameWindow, connectData('different-document'), [ports.port1]],
      [frameWindow, { type: 'something-else' }, [ports.port1]],
      [frameWindow, 'artifact-connect', [ports.port1]],
      [frameWindow, connectData(), []],
    ] as const) {
      connect(source, [...transferred], data)
      expect(() => transport.send(message as never)).toThrow('document changed')
    }
    connect(frameWindow, [ports.port1])
    ports.port1.onmessage?.(new MessageEvent('message', { data: message }))
    expect(listener.onMessage).toHaveBeenCalledWith(message)
    transport.send(message as never)
    expect(post).toHaveBeenCalledWith(message)
    unsubscribe()
    ports.port2.close()
  })

  it('ignores window messages and closes duplicate bootstrap ports without replacing the original', () => {
    const { transport, listener, unsubscribe } = subscribe(() => window)
    const original = new MessageChannel()
    const duplicate = new MessageChannel()
    const closeDuplicate = spyOn(duplicate.port1, 'close')
    connect(window, [original.port1])
    connect(window, [duplicate.port1])
    expect(closeDuplicate).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new MessageEvent('message', { source: window, data: message }))
    duplicate.port1.onmessage?.(new MessageEvent('message', { data: message }))
    expect(listener.onMessage).not.toHaveBeenCalled()
    original.port1.onmessage?.(new MessageEvent('message', { data: message }))
    expect(listener.onMessage).toHaveBeenCalledTimes(1)

    const closeOriginal = spyOn(original.port1, 'close')
    original.port1.onmessage?.(new MessageEvent('message', { data: { type: 'artifact-disconnect' } }))
    expect(listener.onClose).toHaveBeenCalledTimes(1)
    expect(closeOriginal).toHaveBeenCalledTimes(1)
    // Nothing flows after the document is gone, and the transport refuses to send.
    original.port1.onmessage?.(new MessageEvent('message', { data: message }))
    expect(listener.onMessage).toHaveBeenCalledTimes(1)
    expect(() => transport.send(message as never)).toThrow('document changed')
    unsubscribe()
    expect(listener.onClose).toHaveBeenCalledTimes(1)
    original.port2.close()
    duplicate.port2.close()
  })

  it('rejects a null frame even when a message also has a null source', () => {
    const { transport, unsubscribe } = subscribe(() => null)
    const ports = new MessageChannel()
    connect(null, [ports.port1])
    expect(() => transport.send(message as never)).toThrow('document changed')
    unsubscribe()
    ports.port1.close()
    ports.port2.close()
  })

  it('stops listening for a bootstrap once unsubscribed', () => {
    const { transport, unsubscribe } = subscribe(() => window)
    unsubscribe()
    const ports = new MessageChannel()
    connect(window, [ports.port1])
    expect(() => transport.send(message as never)).toThrow('document changed')
    ports.port1.close()
    ports.port2.close()
  })
})
