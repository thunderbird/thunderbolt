/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { startMcpBridge, type McpBridgeIo } from './bridge'

type Listener = Parameters<McpBridgeIo['listen']>[0]

const setup = async (getAccess = async () => 'ready' as const, respondImpl: () => Promise<void> = async () => {}) => {
  let listener: Listener = () => {}
  const respond = mock(respondImpl)
  const unlisten = mock(() => {})
  const io: McpBridgeIo = {
    listen: async (handler) => {
      listener = handler
      return unlisten
    },
    respond,
  }
  await startMcpBridge(getAccess, io)
  const send = async (payload: { id: string; headers: [string, string][]; body: string }) => {
    await listener({ payload })
  }
  return { send, respond }
}

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
})

describe('startMcpBridge', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })
  afterAll(async () => {
    await teardownTestDatabase()
  })

  it('serves a forwarded POST and replies with its status, headers and body', async () => {
    await resetTestDatabase()
    const { send, respond } = await setup()

    await send({
      id: 'req-1',
      headers: [
        ['content-type', 'application/json'],
        ['accept', 'application/json, text/event-stream'],
      ],
      body: initializeBody,
    })

    expect(respond).toHaveBeenCalledTimes(1)
    const [id, response] = respond.mock.calls[0] as unknown as [
      string,
      { status: number; headers: [string, string][]; body: string },
    ]
    expect(id).toBe('req-1')
    expect(response.status).toBe(200)
    expect(response.headers.some(([name]) => name.toLowerCase() === 'content-type')).toBe(true)
    expect(JSON.parse(response.body).result.serverInfo).toBeDefined()
  })

  it('replies 500 when the forwarded payload is malformed', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const { send, respond } = await setup()

    await send({ id: 'req-3', headers: [['x']] as never, body: '{}' })

    const [, response] = respond.mock.calls[0] as unknown as [string, { status: number; body: string }]
    expect(response.status).toBe(500)
    expect(JSON.parse(response.body).error.code).toBe(-32603)
    log.mockRestore()
  })

  it('does not reject when the shell refuses a late reply', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const { send, respond } = await setup(undefined, async () => {
      throw new Error('Unknown or expired MCP request')
    })
    await send({
      id: 'req-late',
      headers: [
        ['content-type', 'application/json'],
        ['accept', 'application/json, text/event-stream'],
      ],
      body: initializeBody,
    })
    expect(respond).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
