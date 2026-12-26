/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

/** Whether this device can serve its data right now. */
export type McpAccess = 'ready' | 'signed_out' | 'locked'

/** A failure whose message is safe and useful to show the calling model. */
export class McpToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'McpToolError'
  }
}

// Model-facing, so plain English rather than Lingui.
const blockedMessages: Record<Exclude<McpAccess, 'ready'>, string> = {
  signed_out: 'Thunderbolt is signed out on this device. Sign in to Thunderbolt and try again.',
  locked: "Thunderbolt's encrypted data is locked on this device. Finish setting up sync in Thunderbolt and try again.",
}

/** A successful tool result carrying `value` as JSON text. */
export const jsonResult = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
})

/** A failed tool result the model can read. */
export const errorResult = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
})

/**
 * Wraps a tool handler: when the device is signed out or locked it returns that reason as an error instead of empty
 * data, and a {@link McpToolError} thrown by the handler becomes an error result. Any other failure is logged and
 * answered with a generic one.
 */
export const withAccess =
  <Args>(getAccess: () => Promise<McpAccess>, handler: (args: Args) => Promise<unknown>) =>
  async (args: Args): Promise<CallToolResult> => {
    const access = await getAccess()
    if (access !== 'ready') {
      return errorResult(blockedMessages[access])
    }
    try {
      return jsonResult(await handler(args))
    } catch (error) {
      if (error instanceof McpToolError) {
        return errorResult(error.message)
      }
      // The raw error can carry SQL and bound values, so it stays in the log.
      console.error('MCP tool failed', error)
      return errorResult('The tool failed unexpectedly. Check the Thunderbolt app and try again.')
    }
  }
