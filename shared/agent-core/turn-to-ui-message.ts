/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Maps Pi agent messages to the AI SDK UI messages the app stores and renders, so a
 * turn recorded outside the app (the CLI) shows up as an ordinary chat. The reverse
 * direction lives in `seed-history.ts` (`buildAgentHistory`).
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ToolCall } from '@earendil-works/pi-ai'
import type { LanguageModelV2Usage } from '@ai-sdk/provider'
import type { UIMessage } from 'ai'
import type { CompactionCheckpoint } from './compaction.ts'

/** The message metadata a recorded turn carries; `modelId` stays unset because a CLI model string is not an app model row id. */
export type TurnMessageMetadata = {
  usage?: LanguageModelV2Usage
  contextTokens?: number
  contextCompaction?: CompactionCheckpoint
}

export type TurnUIMessage = UIMessage<TurnMessageMetadata>

type ToolResult = Extract<AgentMessage, { role: 'toolResult' }>

/** Builds a user message holding `text`. */
export const toUserUIMessage = (id: string, text: string): TurnUIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
})

/** Joins the text blocks of a tool result, the way the live stream words a tool error. */
const resultErrorText = (result: ToolResult): string =>
  result.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim()

const toToolPart = (call: ToolCall, result: ToolResult): TurnUIMessage['parts'][number] =>
  result.isError
    ? {
        type: `tool-${call.name}`,
        toolCallId: call.id,
        state: 'output-error',
        input: call.arguments,
        errorText: resultErrorText(result) || JSON.stringify({ content: result.content }),
      }
    : {
        type: `tool-${call.name}`,
        toolCallId: call.id,
        state: 'output-available',
        input: call.arguments,
        output: { content: result.content, details: result.details },
      }

/**
 * Turns one run of assistant and tool-result messages into a single assistant UI message.
 * Each Pi assistant message becomes a step: `step-start`, then its reasoning, text and
 * tool parts in the order the model produced them. A tool call with no result is omitted.
 *
 * @param id - id of the resulting message
 * @param messages - the run's Pi messages; user messages are ignored
 * @param metadata - usage, context size and compaction checkpoint to attach
 */
export const toAssistantUIMessage = (
  id: string,
  messages: readonly AgentMessage[],
  metadata: TurnMessageMetadata,
): TurnUIMessage => {
  const results = new Map(
    messages.flatMap((message) => (message.role === 'toolResult' ? [[message.toolCallId, message] as const] : [])),
  )
  const parts = messages.flatMap((message): TurnUIMessage['parts'] => {
    if (message.role !== 'assistant') {
      return []
    }
    const content = message.content.flatMap((block): TurnUIMessage['parts'] => {
      if (block.type === 'thinking') {
        return [{ type: 'reasoning', text: block.thinking, state: 'done' }]
      }
      if (block.type === 'text') {
        return [{ type: 'text', text: block.text, state: 'done' }]
      }
      const result = block.type === 'toolCall' ? results.get(block.id) : undefined
      return block.type === 'toolCall' && result ? [toToolPart(block, result)] : []
    })
    return [{ type: 'step-start' }, ...content]
  })
  return { id, role: 'assistant', parts, metadata }
}
