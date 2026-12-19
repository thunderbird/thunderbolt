/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createNdjsonDecoder, encodeNdjsonFrame } from '@/acp/iroh/ndjson'
import type { IrohConnectionLike } from '@/acp/iroh/types'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'

/**
 * The server side of an MCP session over an accepted iroh stream: one JSON-RPC message per
 * ndjson line. EOF, a read error or `close()` closes the connection and fires `onclose` once.
 */
export const createIrohServerTransport = (connection: IrohConnectionLike): Transport => {
  let closed = false

  const transport: Transport = {
    start: async () => {
      void pump()
    },
    send: async (message: JSONRPCMessage) => {
      await connection.send(encodeNdjsonFrame(message))
    },
    close: async () => finish(),
  }

  const finish = (error?: unknown) => {
    if (closed) {
      return
    }
    closed = true
    if (error) {
      transport.onerror?.(error instanceof Error ? error : new Error(String(error)))
    }
    connection.close()
    transport.onclose?.()
  }

  const pump = async () => {
    const decoder = createNdjsonDecoder()
    const reader = connection.readable().getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          return finish()
        }
        if (closed) {
          return
        }
        decoder.push(value).forEach((message) => transport.onmessage?.(message as JSONRPCMessage))
      }
    } catch (error) {
      finish(error)
    }
  }

  return transport
}
