/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The ESP tools extension: how a guest's WebMCP tools cross the protocol.
 *
 * The guest keeps descriptors and callbacks in its own WebMCP registry, native
 * or shim. ESP carries only MCP's three method names: `tools/list` returns
 * descriptors, never callables; `tools/call` names one tool and passes JSON
 * arguments; `notifications/tools/list_changed` asks the host to list again.
 *
 * Same rules as the core (`embedded-surface-protocol.ts`): free text clamps,
 * the list parses per element so one bad descriptor never costs its siblings,
 * and an annotation that fails to parse reads as absent.
 *
 * The Mini App wire protocol v3 (`mini-app-protocol.ts`) carries the same
 * descriptors under its own schema until THU-1446 removes it. Frontend and
 * guest code only, like the core: it imports `zod` at runtime.
 */

import { z } from 'zod'

import { espLimits, parseEach } from './embedded-surface-protocol'
import { clampedString } from './lib/clamped-string'

export const espToolMethods = {
  /** Host → guest request. Lists the guest's tools. */
  list: 'tools/list',
  /** Host → guest request. Runs one tool. */
  call: 'tools/call',
  /** Guest → host notification. The tool list changed; the host lists again. */
  listChanged: 'notifications/tools/list_changed',
} as const

/**
 * Longest tool name the host accepts.
 *
 * Tighter than WebMCP's 128 characters of `[a-zA-Z0-9_.-]`: the host prefixes
 * names with `app_` for the model provider, and OpenAI allows no dots and caps
 * the prefixed name at 64. A name over that gets the whole model request
 * rejected, not just the one tool.
 */
export const espMaxToolNameChars = 60

/** The characters a tool name may use: the provider-safe subset of WebMCP's, with no dots. See {@link espMaxToolNameChars}. */
export const espToolNamePattern = /^[a-zA-Z0-9_-]+$/

/**
 * Longest serialized `inputSchema`. It rides every request the tool is offered in.
 *
 * The one source for these limits. The v3 wire protocol derives its own from
 * here, and the SDK, which cannot import `shared/`, mirrors them in
 * `miniapps/sdk/src/wire-tools.ts` with a test that pins the copies together.
 */
export const espMaxToolSchemaChars = 8_192

/**
 * Is this value serializable, and within `maxChars` once it is?
 *
 * Never throws: `JSON.stringify` throws on a `BigInt` or a cycle, and a throw
 * inside a Zod refinement is not a failed check, it escapes `safeParse` and
 * takes down parsing of every sibling descriptor. This parses untrusted input.
 */
export const isSerializableWithin = (value: unknown, maxChars: number): boolean => {
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === 'string' && serialized.length <= maxChars
  } catch {
    return false
  }
}

/** One descriptor from `tools/list`. Untrusted guest content: bound it and fence it before a model reads it. */
export const espToolSchema = z.object({
  name: z.string().min(1).max(espMaxToolNameChars).regex(espToolNamePattern),
  description: z
    .string()
    .min(1)
    .transform((description) => description.slice(0, espLimits.toolDescription)),
  inputSchema: z
    .record(z.string(), z.unknown())
    .refine((schema) => isSerializableWithin(schema, espMaxToolSchemaChars))
    .optional(),
  annotations: z
    .object({
      /** The app's own claim. Shown in the approval UI at most; it never skips approval. */
      readOnlyHint: z.boolean().optional().catch(undefined),
      title: clampedString(espLimits.title).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
})

export type EspTool = z.infer<typeof espToolSchema>

/** The `tools/list` envelope. Its members are parsed separately by {@link parseEspTools}. */
export const espToolsListResultSchema = z.object({ tools: z.array(z.unknown()) })

/**
 * The usable tools in a `tools/list` result, and how many were dropped.
 *
 * Duplicate names keep the first: the host calls a tool by name, so a second
 * descriptor under the same name could never be reached.
 */
export const parseEspTools = (
  result: z.infer<typeof espToolsListResultSchema>,
): { tools: EspTool[]; dropped: number } => {
  const { items } = parseEach(espToolSchema, result.tools, espLimits.toolsPerSurface)
  const tools = items.filter((tool, index) => items.findIndex((other) => other.name === tool.name) === index)
  return { tools, dropped: result.tools.length - tools.length }
}

/** The minimum result: one string. Clamped rather than rejected, so a tool that ran is never reported as failed. */
export const espToolCallResultSchema = z.object({
  content: clampedString(espLimits.toolResult),
  isError: z.boolean().optional().catch(undefined),
})

export type EspToolCallResult = z.infer<typeof espToolCallResultSchema>
