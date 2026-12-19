/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import type { IrohConnectionLike } from '@/acp/iroh/types'
import { createIrohServerTransport } from './iroh-server-transport'

const encoder = new TextEncoder()

const fakeConnection = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const readable = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
  const connection = {
    send: mock(async (_data: Uint8Array) => {}),
    readable: () => readable,
    close: mock((_reason?: string) => {}),
  } satisfies IrohConnectionLike
  return { connection, controller }
}

// The test preload fakes the clock, so drain microtasks instead of using setTimeout.
const tick = async () => {
  for (let i = 0; i < 25; i++) {
    await Promise.resolve()
  }
}

const started = async () => {
  const { connection, controller } = fakeConnection()
  const transport = createIrohServerTransport(connection)
  const messages: unknown[] = []
  const onclose = mock(() => {})
  const onerror = mock((_error: Error) => {})
  transport.onmessage = (message) => void messages.push(message)
  transport.onclose = onclose
  transport.onerror = onerror
  await transport.start()
  return { connection, controller, transport, messages, onclose, onerror }
}

describe('createIrohServerTransport', () => {
  it('delivers frames split across chunks', async () => {
    const t = await started()
    t.controller.enqueue(encoder.encode('{"jsonrpc":"2.0","id":1,"met'))
    t.controller.enqueue(encoder.encode('hod":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n'))
    await tick()
    expect(t.messages).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ])
  })

  it('sends one ndjson line per message', async () => {
    const t = await started()
    await t.transport.send({ jsonrpc: '2.0', id: 1, result: {} })
    expect(new TextDecoder().decode(t.connection.send.mock.calls[0][0])).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n')
  })

  it('closes the connection and fires onclose once on EOF', async () => {
    const t = await started()
    t.controller.close()
    await tick()
    expect(t.connection.close).toHaveBeenCalledTimes(1)
    expect(t.onclose).toHaveBeenCalledTimes(1)
    expect(t.onerror).not.toHaveBeenCalled()
  })

  it('reports a read error, then closes once', async () => {
    const t = await started()
    t.controller.error(new Error('boom'))
    await tick()
    expect(t.onerror).toHaveBeenCalledTimes(1)
    expect(t.connection.close).toHaveBeenCalledTimes(1)
    expect(t.onclose).toHaveBeenCalledTimes(1)
  })

  it('close() fires onclose once even when called twice', async () => {
    const t = await started()
    await t.transport.close()
    await t.transport.close()
    expect(t.connection.close).toHaveBeenCalledTimes(1)
    expect(t.onclose).toHaveBeenCalledTimes(1)
  })
})
