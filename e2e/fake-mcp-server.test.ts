/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createFakeMcpServer } from './fake-mcp-server'

test('the fake MCP server lists and calls its echo tool', async () => {
  const server = await createFakeMcpServer(0)
  try {
    // `address()` is `string | AddressInfo | null` — the string form is a unix
    // socket, which has no port. Narrow by type rather than with `in`, which
    // does not accept a string operand.
    const address = server.address()
    if (typeof address !== 'object' || address === null) {
      throw new Error('Fake MCP server has no TCP address')
    }
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`))
    const client = new Client({ name: 'test-mcp-probe', version: '1.0.0' })
    await client.connect(transport)
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['echo'])
      expect(await client.callTool({ name: 'echo', arguments: { message: 'blue heron' } })).toMatchObject({
        content: [{ type: 'text', text: 'MCP result: blue heron' }],
      })
    } finally {
      await client.close()
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('the fake MCP server answers 401 without its required bearer', async () => {
  const server = await createFakeMcpServer(0, { requiredBearer: 'sk-test-fake-bearer' })
  try {
    const address = server.address()
    if (typeof address !== 'object' || address === null) {
      throw new Error('Fake MCP server has no TCP address')
    }
    const url = `http://127.0.0.1:${address.port}/mcp`
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    expect((await post({})).status).toBe(401)
    expect((await post({ authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await post({ authorization: 'Bearer sk-test-fake-bearer' })).status).toBe(200)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
