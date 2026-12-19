/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { IrohAcceptedLike, IrohConnectionLike, IrohListenerLike, IrohListenerLoader } from '@/acp/iroh/types'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { useMcpRemoteStore } from '@/stores/mcp-remote-store'
import { startMcpRemoteListener, type RequestLock } from './remote-listener'
import { seedWorld } from './test-helpers'

const flush = async () => {
  for (let i = 0; i < 25; i++) {
    await Promise.resolve()
  }
}

/** A listener whose `accept` hands out `incoming` in order, then waits until `close`. */
const fakeListener = (incoming: IrohAcceptedLike[] = [], ticket = 'ticket-1') => {
  const queue = [...incoming]
  let reject: ((error: Error) => void) | null = null
  const listener: IrohListenerLike = {
    ticket: async () => ticket,
    accept: () =>
      new Promise<IrohAcceptedLike>((resolve, rej) => {
        const next = queue.shift()
        if (next) {
          return resolve(next)
        }
        reject = rej
      }),
    close: mock(async () => reject?.(new Error('listener closed'))),
  }
  return listener
}

/** An in-memory exclusive lock; aborting while waiting rejects with an AbortError, like `navigator.locks`. */
const fakeLock = (): RequestLock => {
  let held = false
  const waiters: (() => void)[] = []
  const release = () => {
    held = false
    waiters.shift()?.()
  }
  const run = async (hold: () => Promise<void>) => {
    held = true
    try {
      await hold()
    } finally {
      release()
    }
  }
  return (signal, hold) => {
    if (!held) {
      return run(hold)
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        waiters.splice(waiters.indexOf(start), 1)
        reject(new DOMException('aborted', 'AbortError'))
      }
      const start = () => {
        signal.removeEventListener('abort', onAbort)
        run(hold).then(resolve, reject)
      }
      waiters.push(start)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

const getAccess = async () => 'ready' as const

beforeEach(() => useMcpRemoteStore.getState().clear())

describe('multi-tab', () => {
  it('lets one tab listen, resolves a waiting tab quietly on abort, and hands over on close', async () => {
    const requestLock = fakeLock()
    const loads: string[] = []
    const listeners: IrohListenerLike[] = []
    const loadListener: IrohListenerLoader = async (secret) => {
      loads.push(secret)
      const listener = fakeListener()
      listeners.push(listener)
      return listener
    }

    const holder = new AbortController()
    const first = startMcpRemoteListener({
      secretKeyHex: 'secret',
      getAccess,
      signal: holder.signal,
      requestLock,
      loadListener,
    })
    const waiting = new AbortController()
    const second = startMcpRemoteListener({
      secretKeyHex: 'secret',
      getAccess,
      signal: waiting.signal,
      requestLock,
      loadListener,
    })
    const third = new AbortController()
    const takeover = startMcpRemoteListener({
      secretKeyHex: 'secret',
      getAccess,
      signal: third.signal,
      requestLock,
      loadListener,
    })
    await flush()
    expect(loads).toEqual(['secret'])

    waiting.abort()
    await expect(second).resolves.toBeUndefined()
    expect(loads).toEqual(['secret'])

    holder.abort()
    await first
    await flush()
    expect(loads).toEqual(['secret', 'secret'])

    third.abort()
    await takeover
  })

  it('does not swallow other lock errors', async () => {
    const requestLock: RequestLock = async () => {
      throw new Error('lock broke')
    }
    await expect(
      startMcpRemoteListener({ secretKeyHex: 's', getAccess, signal: new AbortController().signal, requestLock }),
    ).rejects.toThrow('lock broke')
  })
})

describe('ticket', () => {
  it('clears a stale ticket, writes the live one, and clears it on stop', async () => {
    useMcpRemoteStore.getState().setTicket('stale')
    const seen: (string | null)[] = []
    const unsubscribe = useMcpRemoteStore.subscribe((state) => void seen.push(state.ticket))
    const controller = new AbortController()
    const done = startMcpRemoteListener({
      secretKeyHex: 's',
      getAccess,
      signal: controller.signal,
      requestLock: fakeLock(),
      loadListener: async () => fakeListener([], 'live'),
    })
    await flush()
    expect(useMcpRemoteStore.getState().ticket).toBe('live')
    controller.abort()
    await done
    expect(useMcpRemoteStore.getState().ticket).toBeNull()
    expect(seen).toEqual([null, 'live', null])
    unsubscribe()
  })
})

describe('over the real core', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    await seedWorld()
  })

  it('answers initialize, tools/list and tools/call to an approved peer', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const readable = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
    const frames: string[] = []
    const waiters: (() => void)[] = []
    const connection: IrohConnectionLike = {
      send: async (data) => {
        frames.push(new TextDecoder().decode(data))
        waiters.splice(0).forEach((wake) => wake())
      },
      readable: () => readable,
      close: () => {},
    }
    const nextFrame = async (count: number) => {
      while (frames.length < count) {
        await new Promise<void>((resolve) => void waiters.push(resolve))
      }
      return JSON.parse(frames[count - 1]) as { result: { tools?: { name: string }[]; content?: { text: string }[] } }
    }
    const write = (...messages: object[]) =>
      controller.enqueue(
        new TextEncoder().encode(messages.map((m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join('')),
      )

    useMcpRemoteStore.getState().approve('peer')
    const abort = new AbortController()
    const done = startMcpRemoteListener({
      secretKeyHex: 's',
      getAccess,
      signal: abort.signal,
      requestLock: fakeLock(),
      loadListener: async () => fakeListener([{ remoteNodeId: 'peer', connection }]),
    })

    write({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })
    await nextFrame(1)
    write({ method: 'notifications/initialized' }, { id: 2, method: 'tools/list' })
    expect((await nextFrame(2)).result.tools).toHaveLength(14)
    write({ id: 3, method: 'tools/call', params: { name: 'list_chats', arguments: {} } })
    const called = await nextFrame(3)
    const { items } = JSON.parse(called.result.content?.[0].text ?? '{}') as { items: { title: string }[] }
    expect(items.map((item) => item.title)).toContain('Launch plan')
    expect((called.result as { isError?: boolean }).isError).toBeFalsy()

    abort.abort()
    await done
  })
})
