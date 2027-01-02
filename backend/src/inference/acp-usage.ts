/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { maxPostgresInteger } from '@/db/limits'
import { z } from 'zod'

/** ACP reports input separately from cache reads and writes. */
export type AgentUsage = Readonly<{
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens: number
}>

const tokenCount = z.number().int().min(0).max(maxPostgresInteger)
const cacheCount = tokenCount.nullish().transform((count) => count ?? undefined)

// The only place that knows the ACP `usage` shape. The field is unstable upstream (a draft renames it
// `token_usage`), so a change lands here and nowhere else.
const turnResult = z.object({
  jsonrpc: z.literal('2.0'),
  // A success response answers a request, so the key is present (the ACP request id may be null); a notification
  // or an error response never counts.
  id: z.union([z.string(), z.number(), z.null()]),
  method: z.never().optional(),
  error: z.never().optional(),
  result: z.object({
    stopReason: z.string(),
    usage: z.object({
      inputTokens: tokenCount,
      outputTokens: tokenCount,
      cachedReadTokens: cacheCount,
      cachedWriteTokens: cacheCount,
      totalTokens: tokenCount.optional(),
    }),
  }),
})

/** A WebSocket frame as a route receives it: text, or one of the binary forms a socket can deliver. */
export type AgentFrame = string | ArrayBuffer | SharedArrayBuffer | ArrayBufferView | Blob

/**
 * Read the usage from an agent-to-app ACP frame. Returns it only when the frame is the JSON-RPC success response
 * of a `session/prompt` turn (any stop reason, cancelled included) with valid token counts; anything else,
 * including binary frames and invalid input, returns null. Pure and never throws: the agent is untrusted and a
 * turn must not fail on metering.
 */
export const observeAgentUsage = (frame: AgentFrame): AgentUsage | null => {
  // A binary frame never bills. Streaming frames can carry model text, so the parse is skipped unless the text
  // names `stopReason`; both checks allocate nothing.
  if (
    frame instanceof ArrayBuffer ||
    frame instanceof SharedArrayBuffer ||
    ArrayBuffer.isView(frame) ||
    frame instanceof Blob
  ) {
    return null
  }
  try {
    // Inside the try so a frame the checks above miss (a cross-realm buffer) returns null instead of throwing.
    if (!frame.includes('"stopReason"')) {
      return null
    }
    const parsed = turnResult.safeParse(JSON.parse(frame))
    if (!parsed.success) {
      return null
    }
    const {
      inputTokens,
      outputTokens,
      cachedReadTokens: cacheReadTokens,
      cachedWriteTokens: cacheWriteTokens,
      totalTokens,
    } = parsed.data.result.usage
    const sum = inputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    if (sum > maxPostgresInteger) {
      return null
    }
    return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens: totalTokens ?? sum }
  } catch {
    return null
  }
}
