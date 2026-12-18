/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { act, render } from '@testing-library/react'
import { describe, expect, it, mock, spyOn } from 'bun:test'
import { espProtocolMarker } from '@shared/embedded-surface-protocol'
import { SandboxedHtmlFrame } from './sandboxed-html-frame'

const envelope = (sessionId: string) => ({ jsonrpc: '2.0', protocol: espProtocolMarker, sessionId }) as const
const initializeParams = {
  protocolVersion: 1,
  surface: 'artifact',
  name: 'HTML artifact',
  capabilities: { errors: true },
}
const sizeChanged = (sessionId: string, height = 100) => ({
  ...envelope(sessionId),
  method: 'ui/notifications/size-changed',
  params: { height },
})
const handshake = (sessionId: string) => ({
  ...envelope(sessionId),
  id: 1,
  method: 'ui/initialize',
  params: initializeParams,
})
const bootstrap = (iframe: HTMLIFrameElement) => {
  const srcdoc = iframe.getAttribute('srcdoc') ?? ''
  return {
    nonce: /var NONCE = "([^"]+)"/.exec(srcdoc)?.[1] ?? '',
    sessionId: /var SESSION_ID = "([^"]+)"/.exec(srcdoc)?.[1] ?? '',
  }
}
const deliver = (port: MessagePort, data: unknown) => port.onmessage?.(new MessageEvent('message', { data }))

describe('SandboxedHtmlFrame', () => {
  it('renders a script-sandboxed iframe whose srcdoc contains the html plus the harness', () => {
    const { container } = render(<SandboxedHtmlFrame html="<h1>Chart</h1>" title="My chart" />)
    const iframe = container.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe?.getAttribute('title')).toBe('My chart')
    const srcdoc = iframe?.getAttribute('srcdoc') ?? ''
    expect(srcdoc).toContain('<h1>Chart</h1>')
    expect(srcdoc).toContain('postMessage')
  })

  it('never grants same-origin access to the sandboxed content', () => {
    const { container } = render(<SandboxedHtmlFrame html="<p>x</p>" title="t" />)
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).not.toContain('allow-same-origin')
  })

  it('injects the offline CSP but no harness when scripts are disabled (streaming preview)', () => {
    const { container } = render(<SandboxedHtmlFrame html="<p>partial</p>" title="t" allowScripts={false} />)
    const iframe = container.querySelector('iframe')
    const srcdoc = iframe?.getAttribute('srcdoc') ?? ''
    expect(srcdoc).toContain('<p>partial</p>')
    expect(srcdoc).toContain('Content-Security-Policy') // preview is still offline
    expect(srcdoc).not.toContain('postMessage') // but no harness — scripts are off
    expect(iframe?.getAttribute('sandbox')).toBe('')
  })
  it('takes no clicks when scripts are off, so a link cannot navigate the picture away', () => {
    const preview = render(
      <SandboxedHtmlFrame html="<a href='https://example.com'>x</a>" title="t" allowScripts={false} />,
    )
    expect(preview.container.querySelector('iframe')?.className).toContain('pointer-events-none')
    const live = render(<SandboxedHtmlFrame html="<p>x</p>" title="t" />)
    expect(live.container.querySelector('iframe')?.className).not.toContain('pointer-events-none')
  })
  it('registers requests once per ready document and revokes them across reloads', async () => {
    type Request = (method: string, params: unknown) => Promise<unknown>
    const requests: (Request | null)[] = []
    const onRequestReady = mock((request: Request | null) => {
      requests.push(request)
    })
    const { container, rerender } = render(
      <SandboxedHtmlFrame html="<p>First</p>" title="Page" onRequestReady={onRequestReady} />,
    )
    const iframe = container.querySelector('iframe')!
    Object.defineProperty(iframe, 'contentWindow', { value: {} as Window })
    const first = bootstrap(iframe)
    expect(first.nonce).toBeTruthy()
    expect(first.sessionId).toBeTruthy()
    expect(first.sessionId).not.toBe(first.nonce)
    const connect = (port: MessagePort, artifactNonce = first.nonce) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { artifactNonce, type: 'artifact-connect' },
          ports: [port],
        }),
      )
    const ports = new MessageChannel()
    const closed = spyOn(ports.port1, 'close')
    const send = spyOn(ports.port1, 'postMessage')
    await act(async () => {
      connect(ports.port1)
      deliver(ports.port1, handshake(first.sessionId))
      // A second handshake is answered with an error and registers nothing.
      deliver(ports.port1, { ...handshake(first.sessionId), id: 2 })
    })
    // Handshaken, but the page has not loaded: nothing to observe yet.
    expect(onRequestReady).not.toHaveBeenCalled()
    await act(async () => deliver(ports.port1, sizeChanged(first.sessionId)))
    expect(send.mock.calls[0][0]).toMatchObject({ id: 1, result: { sessionId: first.sessionId } })
    expect(send.mock.calls[1][0]).toMatchObject({ id: 2, error: { code: -32600 } })
    expect(onRequestReady).toHaveBeenCalledTimes(1)
    const request = requests[0]!
    const pending = request('page/snapshot', {})
    expect(send.mock.calls[2][0]).toMatchObject({ ...envelope(first.sessionId), id: 1, method: 'page/snapshot' })
    rerender(<SandboxedHtmlFrame html="<p>Second</p>" title="Page" onRequestReady={onRequestReady} />)
    expect(requests.at(-1)).toBeNull()
    expect(closed).toHaveBeenCalledTimes(1)
    expect(await pending).toBeNull()
    await expect(request('page/snapshot', {})).rejects.toThrow('document changed')
    // The previous document's port is dead: its handshake neither registers nor revives anything.
    act(() => deliver(ports.port1, handshake(first.sessionId)))
    expect(requests.at(-1)).toBeNull()
    const next = bootstrap(iframe)
    expect(next.nonce).not.toBe(first.nonce)
    expect(next.sessionId).not.toBe(first.sessionId)
    const nextPorts = new MessageChannel()
    await act(async () => {
      connect(nextPorts.port1, next.nonce)
      deliver(nextPorts.port1, handshake(next.sessionId))
      deliver(nextPorts.port1, sizeChanged(next.sessionId))
    })
    expect(requests.at(-1)).toBeFunction()
    expect(requests.at(-1)).not.toBe(request)
    ports.port2.close()
    nextPorts.port2.close()
  })

  it('answers a request with the guest result, and with null when the guest errors', async () => {
    type Request = (method: string, params: unknown) => Promise<unknown>
    const requests: (Request | null)[] = []
    const { container } = render(
      <SandboxedHtmlFrame html="<p>Page</p>" title="Page" onRequestReady={(request) => requests.push(request)} />,
    )
    const iframe = container.querySelector('iframe')!
    Object.defineProperty(iframe, 'contentWindow', { value: {} as Window })
    const { nonce, sessionId } = bootstrap(iframe)
    const ports = new MessageChannel()
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { artifactNonce: nonce, type: 'artifact-connect' },
          ports: [ports.port1],
        }),
      )
      deliver(ports.port1, handshake(sessionId))
      deliver(ports.port1, sizeChanged(sessionId))
    })
    const request = requests[0]!
    const answered = request('page/snapshot', {})
    deliver(ports.port1, { ...envelope(sessionId), id: 1, result: { text: 'hi' } })
    expect(await answered).toEqual({ text: 'hi' })
    const failed = request('page/action', {})
    deliver(ports.port1, { ...envelope(sessionId), id: 2, error: { code: -32601, message: 'nope' } })
    expect(await failed).toBeNull()
    ports.port2.close()
  })

  it('reports runtime errors and heights only after the handshake, and clamps the height', async () => {
    const onError = mock((_error: string) => {})
    const onHeightChange = mock((_height: number) => {})
    const { container } = render(
      <SandboxedHtmlFrame
        html="<p>Page</p>"
        title="Page"
        autoHeight
        onError={onError}
        onHeightChange={onHeightChange}
      />,
    )
    const iframe = container.querySelector('iframe')!
    Object.defineProperty(iframe, 'contentWindow', { value: {} as Window })
    const { nonce, sessionId } = bootstrap(iframe)
    const ports = new MessageChannel()
    const error = {
      ...envelope(sessionId),
      method: 'ui/notifications/error',
      params: { reason: 'handler', message: 'boom' },
    }
    const size = (height: number) => ({
      ...envelope(sessionId),
      method: 'ui/notifications/size-changed',
      params: { height },
    })
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { artifactNonce: nonce, type: 'artifact-connect' },
          ports: [ports.port1],
        }),
      )
      deliver(ports.port1, error)
      deliver(ports.port1, size(100))
    })
    expect(onError).not.toHaveBeenCalled()
    expect(onHeightChange).not.toHaveBeenCalled()
    await act(async () => {
      deliver(ports.port1, handshake(sessionId))
      deliver(ports.port1, error)
      deliver(ports.port1, size(1_000_000))
      deliver(ports.port1, size(Infinity))
      deliver(ports.port1, { ...error, sessionId: 'previous-document' })
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith('Error answering a host request: boom')
    expect(onHeightChange).toHaveBeenCalledTimes(1)
    expect(onHeightChange).toHaveBeenCalledWith(20_000)
    ports.port2.close()
  })

  it('revokes pending and retained requests when the original document navigates away', async () => {
    type Request = (method: string, params: unknown) => Promise<unknown>
    const requests: (Request | null)[] = []
    const { container } = render(
      <SandboxedHtmlFrame html="<p>Page</p>" title="Page" onRequestReady={(request) => requests.push(request)} />,
    )
    const iframe = container.querySelector('iframe')!
    Object.defineProperty(iframe, 'contentWindow', { value: {} as Window })
    const { nonce, sessionId } = bootstrap(iframe)
    const ports = new MessageChannel()
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { artifactNonce: nonce, type: 'artifact-connect' },
          ports: [ports.port1],
        }),
      )
      deliver(ports.port1, handshake(sessionId))
      deliver(ports.port1, sizeChanged(sessionId))
    })
    const request = requests[0]!
    const pending = request('page/action', { type: 'type', text: 'value' })
    act(() => {
      deliver(ports.port1, { type: 'artifact-disconnect' })
      deliver(ports.port1, { ...envelope(sessionId), id: 1, result: true })
    })
    expect(requests.at(-1)).toBeNull()
    expect(await pending).toBeNull()
    await expect(request('page/action', { type: 'type', text: 'later' })).rejects.toThrow('document changed')
    ports.port2.close()
  })

  it('rejects foreign-frame and stale-document handshakes', async () => {
    const onReady = mock(() => {})
    const { container } = render(<SandboxedHtmlFrame html="<p>First</p>" title="Page" onReady={onReady} />)
    const iframe = container.querySelector('iframe')!
    Object.defineProperty(iframe, 'contentWindow', { value: {} as Window })
    const { nonce, sessionId } = bootstrap(iframe)
    const stale = new MessageChannel()
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { source: window, data: handshake(sessionId) }))
      // A bootstrap from a stale document (wrong nonce) never binds its port.
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { artifactNonce: 'wrong-document', type: 'artifact-connect' },
          ports: [stale.port1],
        }),
      )
      deliver(stale.port1, handshake(sessionId))
    })
    expect(nonce).toBeTruthy()
    expect(onReady).not.toHaveBeenCalled()
    stale.port2.close()
  })

  it('ignores a handshake naming another session', async () => {
    const onReady = mock(() => {})
    const { container } = render(<SandboxedHtmlFrame html="<p>First</p>" title="Page" onReady={onReady} />)
    const iframe = container.querySelector('iframe')!
    Object.defineProperty(iframe, 'contentWindow', { value: {} as Window })
    const { nonce } = bootstrap(iframe)
    const ports = new MessageChannel()
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { artifactNonce: nonce, type: 'artifact-connect' },
          ports: [ports.port1],
        }),
      )
      deliver(ports.port1, handshake('previous-document'))
    })
    expect(onReady).not.toHaveBeenCalled()
    ports.port2.close()
  })
})
