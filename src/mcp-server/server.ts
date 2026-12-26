/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import type { McpAccess } from './access'
import { registerChatTools } from './tools/chats'
import { registerLibraryTools } from './tools/library'

export type { McpAccess } from './access'

export type McpServerDeps = { db: AnyDrizzleDatabase; getAccess: () => Promise<McpAccess> }

/** Builds the read-only Thunderbolt MCP server with every tool registered. */
export const createThunderboltMcpServer = (deps: McpServerDeps): McpServer => {
  const server = new McpServer({ name: 'thunderbolt', version: '1.0.0' })
  registerChatTools(server, deps)
  registerLibraryTools(server, deps)
  return server
}

/**
 * Answers one MCP HTTP request. The transport is stateless, so each request gets its own server and transport,
 * both closed once the response is built.
 */
export const handleMcpRequest = async (request: Request, deps: McpServerDeps): Promise<Response> => {
  const server = createThunderboltMcpServer(deps)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await transport.close()
    await server.close()
  }
}
