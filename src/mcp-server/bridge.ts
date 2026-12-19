/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getDb } from '@/db/database'
import { mcpUrl } from './constants'
import { handleMcpRequest, type McpAccess } from './server'

/** Payload of the `mcp-request` event the Tauri shell emits for each authenticated POST. */
type McpRequestEvent = { id: string; headers: [string, string][]; body: string }

type McpResponse = { status: number; headers: [string, string][]; body: string }

/** The Tauri calls the bridge makes; tests supply fakes. */
export type McpBridgeIo = {
  listen: (handler: (event: { payload: McpRequestEvent }) => void) => Promise<UnlistenFn>
  respond: (id: string, response: McpResponse) => Promise<void>
}

const tauriIo: McpBridgeIo = {
  listen: (handler) => listen<McpRequestEvent>('mcp-request', handler),
  respond: (id, response) => invoke('mcp_respond', { id, response }),
}

const internalError: McpResponse = {
  status: 500,
  headers: [['content-type', 'application/json']],
  body: JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }),
}

/** Serves one request through the MCP core; any throw becomes a 500 JSON-RPC error. */
const serve = async ({ headers, body }: McpRequestEvent, getAccess: () => Promise<McpAccess>): Promise<McpResponse> => {
  try {
    const request = new Request(mcpUrl, { method: 'POST', headers, body })
    const response = await handleMcpRequest(request, { db: getDb(), getAccess })
    return { status: response.status, headers: [...response.headers], body: await response.text() }
  } catch (error) {
    console.error('MCP request failed', error)
    return internalError
  }
}

/**
 * Answers the requests the Tauri shell forwards from its local MCP listener. Resolves to the unlisten function.
 * The shell answers 504 itself if the reply takes longer than its own deadline.
 */
export const startMcpBridge = (getAccess: () => Promise<McpAccess>, io: McpBridgeIo = tauriIo): Promise<UnlistenFn> =>
  io.listen(async ({ payload }) => {
    const response = await serve(payload, getAccess)
    // The shell rejects a reply it already gave up on (its own 504), which is not an error here.
    try {
      await io.respond(payload.id, response)
    } catch (error) {
      console.warn('MCP reply was not delivered', error)
    }
  })
