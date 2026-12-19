/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import type { invoke } from '@tauri-apps/api/core'
import { createNativePageConnection, createNativePageSession } from './native-connection'
import { createDesktopRelay } from './native-relay'
import type { NativePageRelay } from './native-transport'

const hostContext = { theme: 'light', locale: 'en', platform: 'desktop' } as const
const open = (relay: NativePageRelay) => createNativePageConnection({ name: 'Page', relay, hostContext })

describe('native page connection', () => {
  it('handshakes as the guest and relays a page request to the native side', async () => {
    const relay = mock<NativePageRelay>(async () => ({ title: 'Hello' }))
    const page = open(relay)
    expect(await page.request('page/snapshot', { screenshot: false })).toEqual({ title: 'Hello' })
    expect(relay.mock.calls[0].slice(0, 2)).toEqual(['page/snapshot', { screenshot: false }])
    page.close()
  })

  it('surfaces a native failure as an error carrying its message', async () => {
    const page = open(async () => {
      throw new Error('Browser coordinates are outside the tab viewport')
    })
    await expect(page.request('page/action', {})).rejects.toThrow('outside the tab viewport')
    page.close()
  })

  it('answers a method outside the page vocabulary as not found, without reaching native code', async () => {
    const relay = mock<NativePageRelay>(async () => null)
    const page = open(relay)
    await expect(page.request('tools/call', {})).rejects.toThrow('Method not found')
    expect(relay).not.toHaveBeenCalled()
    page.close()
  })

  it('does not start a request that was already stopped', async () => {
    const relay = mock<NativePageRelay>(async () => null)
    const page = open(relay)
    await expect(page.request('page/snapshot', {}, AbortSignal.abort(new Error('Stopped')))).rejects.toThrow('Stopped')
    expect(relay).not.toHaveBeenCalled()
    page.close()
  })

  it('aborts the relay and rejects with the reason when Stop arrives mid-request', async () => {
    let relaySignal: AbortSignal | undefined
    const started = Promise.withResolvers<void>()
    const page = open((_method, _params, signal) => {
      relaySignal = signal
      started.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    })
    const stop = new AbortController()
    const pending = page.request('page/action', { type: 'key', key: 'Enter' }, stop.signal)
    await started.promise
    stop.abort(new Error('Stopped'))
    await expect(pending).rejects.toThrow('Stopped')
    expect(relaySignal?.aborted).toBe(true)
    page.close()
  })

  it('revokes in-flight work and settles the request when the document is replaced', async () => {
    let relaySignal: AbortSignal | undefined
    const started = Promise.withResolvers<void>()
    const page = open((_method, _params, signal) => {
      relaySignal = signal
      started.resolve()
      return new Promise(() => {})
    })
    const pending = page.request('page/snapshot', {})
    await started.promise
    page.close()
    await expect(pending).rejects.toThrow('document changed')
    expect(relaySignal?.aborted).toBe(true)
    await expect(page.request('page/snapshot', {})).rejects.toThrow('document changed')
  })
})

describe('concurrent requests', () => {
  it('cancels only the request that was stopped', async () => {
    const signals: AbortSignal[] = []
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const page = open((_method, _params, signal) => {
      signals.push(signal)
      started[signals.length - 1].resolve()
      return new Promise(() => {})
    })
    const firstStop = new AbortController()
    const first = page.request('page/picker', {}, firstStop.signal)
    const second = page.request('page/action', {}, new AbortController().signal)
    await Promise.all(started.map((entry) => entry.promise))
    firstStop.abort(new Error('Stopped'))
    await expect(first).rejects.toThrow('Stopped')
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
    page.close()
    expect(signals[1].aborted).toBe(true)
    await expect(second).rejects.toThrow('document changed')
  })
})

describe('page session', () => {
  const state = (url: string, isLoading = false) => ({ url, isLoading })

  it('replaces the connection when the origin changes or a load begins, and rejects work pending on the old one', async () => {
    const relays: AbortSignal[] = []
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const session = createNativePageSession({
      name: 'Page',
      hostContext,
      relay: (_method, _params, signal) => {
        relays.push(signal)
        started[relays.length - 1].resolve()
        return new Promise(() => {})
      },
    })
    session.observe(state('https://a.test/'))
    const pending = session.request('page/snapshot', {})
    await started[0].promise
    session.observe(state('https://a.test/'))
    expect(relays[0].aborted).toBe(false)
    // Same document: a hash change or history.pushState alters the address only.
    session.observe(state('https://a.test/page#section'))
    session.observe(state('https://a.test/other'))
    expect(relays[0].aborted).toBe(false)
    session.observe(state('https://a.test/other', true))
    await expect(pending).rejects.toThrow('document changed')
    expect(relays[0].aborted).toBe(true)
    session.observe(state('https://a.test/other'))
    const next = session.request('page/snapshot', {})
    await started[1].promise
    expect(relays[1].aborted).toBe(false)
    session.observe(state('https://b.test/'))
    await expect(next).rejects.toThrow('document changed')
    expect(relays[1].aborted).toBe(true)
    session.close()
  })

  it('judges the first observation against the state the session started with', async () => {
    const relays: AbortSignal[] = []
    const started = Promise.withResolvers<void>()
    const session = createNativePageSession({
      name: 'Page',
      hostContext,
      initialState: state('https://a.test/'),
      relay: (_method, _params, signal) => {
        relays.push(signal)
        started.resolve()
        return new Promise(() => {})
      },
    })
    const pending = session.request('page/snapshot', {})
    await started.promise
    session.observe(state('https://a.test/', true))
    await expect(pending).rejects.toThrow('document changed')
    expect(relays[0].aborted).toBe(true)
    session.close()
  })

  it('opens no new connection when a document change is observed after close', async () => {
    const relay = mock<NativePageRelay>(async () => null)
    const session = createNativePageSession({
      name: 'Page',
      hostContext,
      initialState: state('https://a.test/'),
      relay,
    })
    session.close()
    session.observe(state('https://b.test/'))
    // A connection opened after close would serve this request; the closed one rejects it.
    await expect(session.request('page/snapshot', {})).rejects.toThrow('document changed')
    expect(relay).not.toHaveBeenCalled()
  })
})

describe('desktop relay', () => {
  const action = { type: 'key', key: 'Enter' } as const
  const native = () =>
    mock(
      async <T>(command: string, _args?: unknown): Promise<T> =>
        (command === 'browser_begin_agent_action' ? 7 : {}) as T,
    )

  it('maps each page request to its Tauri command', async () => {
    const calls = native()
    const relay = createDesktopRelay('tab', calls as typeof invoke)
    const signal = new AbortController().signal
    await relay('page/snapshot', { screenshot: true }, signal)
    await relay('page/picker', { enabled: true, requestId: 'r' }, signal)
    await relay('page/pick', { requestId: 'r' }, signal)
    expect(calls.mock.calls).toEqual([
      ['browser_agent_snapshot', { label: 'tab', screenshot: true }],
      ['browser_set_picker', { label: 'tab', enabled: true, requestId: 'r' }],
      ['browser_poll_picker', { label: 'tab', requestId: 'r' }],
    ])
  })

  it('holds and releases an exact native input ticket for an action', async () => {
    const calls = native()
    const page = open(createDesktopRelay('tab', calls as typeof invoke))
    expect(await page.request('page/action', action)).toBe(true)
    expect(calls.mock.calls.map(([name]) => name)).toEqual([
      'browser_begin_agent_action',
      'browser_agent_action',
      'browser_cancel_agent_action',
    ])
    page.close()
  })

  it('revokes queued input when Stop arrives while the native action is still running', async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const calls = mock(async <T>(command: string, _args?: unknown): Promise<T> => {
      if (command === 'browser_agent_action') {
        started.resolve()
        await finish.promise
      }
      return (command === 'browser_begin_agent_action' ? 7 : undefined) as T
    })
    const page = open(createDesktopRelay('tab', calls as typeof invoke))
    const stop = new AbortController()
    const pending = page.request('page/action', action, stop.signal)
    await started.promise
    stop.abort(new Error('Stopped'))
    await expect(pending).rejects.toThrow('Stopped')
    expect(calls.mock.calls.map(([name]) => name)).toContain('browser_cancel_agent_action')
    finish.resolve()
    page.close()
  })

  it('revokes queued input when the document is replaced', async () => {
    const started = Promise.withResolvers<void>()
    const calls = mock(async <T>(command: string, _args?: unknown): Promise<T> => {
      if (command === 'browser_agent_action') {
        started.resolve()
        return new Promise<T>(() => {})
      }
      return (command === 'browser_begin_agent_action' ? 7 : undefined) as T
    })
    const page = open(createDesktopRelay('tab', calls as typeof invoke))
    const pending = page.request('page/action', action)
    await started.promise
    page.close()
    await expect(pending).rejects.toThrow('document changed')
    expect(calls.mock.calls.map(([name]) => name)).toContain('browser_cancel_agent_action')
  })

  it('rejects methods it does not know', async () => {
    const relay = createDesktopRelay('tab', native() as typeof invoke)
    await expect(relay('page/eval', {}, new AbortController().signal)).rejects.toThrow('Unsupported')
  })
})
