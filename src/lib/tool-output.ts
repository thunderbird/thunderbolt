/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { DynamicToolUIPart, ToolUIPart } from 'ai'
import { z } from 'zod'

const envelopeSchema = z.object({
  details: z.unknown().optional(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })).optional(),
})

/**
 * Read a finished tool call's output with `schema`: `undefined` before it finishes or when it does not match.
 *
 * Parsed rather than cast, and tolerant of the MCP-style `{ content: [{ type: 'text', text }], details }`
 * envelope. The Pi harness returns every app tool's result in that envelope, with the raw output in
 * `details`, and so does a remote ACP agent, whose pi `AgentToolResult` the ACP layer forwards verbatim
 * as `rawOutput` (`cli/src/acp/harness-to-acp.ts`). Some providers also wrap a tool result this way. A bare
 * cast cannot fail, so a wrapped result once sailed through as an object whose fields were `undefined`.
 * This runs during render, so nothing here may throw.
 */
export const parseToolOutput = <T>(schema: z.ZodType<T>, part: ToolUIPart | DynamicToolUIPart): T | undefined => {
  const output = part.output
  if (output === undefined || output === null) {
    return undefined
  }

  const direct = schema.safeParse(output)
  if (direct.success) {
    return direct.data
  }

  const envelope = envelopeSchema.safeParse(output)
  if (!envelope.success) {
    return undefined
  }

  const fromDetails = schema.safeParse(envelope.data.details)
  if (fromDetails.success) {
    return fromDetails.data
  }

  // Last resort: the same object re-serialized into the text block.
  const text = envelope.data.content?.find((entry) => entry.type === 'text')?.text
  if (text === undefined) {
    return undefined
  }
  const parsedText = z
    .string()
    .transform((value, ctx) => {
      try {
        return JSON.parse(value) as unknown
      } catch {
        ctx.addIssue({ code: 'custom', message: 'not JSON' })
        return z.NEVER
      }
    })
    .pipe(schema)
    .safeParse(text)
  return parsedText.success ? parsedText.data : undefined
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The part with its output rewritten by `map`, in whichever shape {@link parseToolOutput} reads it from: the bare
 * output, the envelope's `details`, or the copy re-serialized into its text block. `map` gets the raw value that
 * matched `schema`, so fields the schema doesn't name are kept. A part no shape matches is returned as it is.
 */
export const mapToolOutput = <P extends ToolUIPart | DynamicToolUIPart>(
  schema: z.ZodType,
  part: P,
  map: (value: unknown) => unknown,
): P => {
  const output: unknown = part.output
  if (output === undefined || output === null) {
    return part
  }
  const withOutput = (value: unknown) => ({ ...part, output: value }) as P
  if (schema.safeParse(output).success) {
    return withOutput(map(output))
  }
  const envelope = envelopeSchema.safeParse(output)
  if (!envelope.success || typeof output !== 'object') {
    return part
  }
  const { details, content } = output as { details?: unknown; content?: Array<{ type: string; text?: unknown }> }
  const textIndex = envelope.data.content?.findIndex((entry) => entry.type === 'text') ?? -1
  const text = envelope.data.content?.[textIndex]?.text
  const parsedText = text === undefined ? undefined : parseJson(text)
  const isDetailsMatch = schema.safeParse(details).success
  const isTextMatch = !!content && parsedText !== undefined && schema.safeParse(parsedText).success
  if (!isDetailsMatch && !isTextMatch) {
    return part
  }
  // An MCP result carries the same output twice, as `details` and as JSON text, and both must change.
  return withOutput({
    ...output,
    ...(isDetailsMatch ? { details: map(details) } : {}),
    ...(isTextMatch
      ? {
          content: content.map((entry, index) =>
            index === textIndex ? { ...entry, text: JSON.stringify(map(parsedText)) } : entry,
          ),
        }
      : {}),
  })
}
