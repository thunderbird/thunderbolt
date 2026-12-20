/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Maps a thread's prior conversation turns into Pi {@link AgentMessage}s so a
 * freshly built harness starts with that history seeded into its session
 * (`harness.appendMessage`). Without it the harness is prompted with only the
 * latest user turn and the agent forgets everything said before — every turn
 * would start from a blank transcript.
 *
 * Text-only turns (the app) are rebuilt from their text. Turns saved by the CLI also carry tool calls and
 * results, which are rebuilt with matched ids so a resumed chat keeps its tool history; a call with no saved
 * result is dropped, since providers reject a `tool_use` without its `tool_result`. Prior assistant turns are
 * rebuilt via Pi's exported `fauxAssistantMessage` helper, the supported way to synthesize a well-formed
 * `AssistantMessage` without hand-fabricating its usage/provider metadata (none of which is sent on the wire
 * for a historical turn anyway).
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { fauxAssistantMessage, fauxText, type TextContent, type ToolCall } from '@earendil-works/pi-ai'
import { isRecord } from '../lib/is-record.ts'
import type { CompactionCheckpoint } from './compaction.ts'
import type { TurnUIMessage } from './turn-to-ui-message.ts'

/** A prior conversation turn reduced to its role and concatenated text. The app
 *  derives these from its `ThunderboltUIMessage[]` using app types only, so it can
 *  build the seed list without statically importing (and bundling) the engine. */
export type SeedTurn = {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/**
 * Build the Pi {@link AgentMessage}s for a list of prior turns, ready to seed into
 * a harness session in order. Empty-text turns are skipped so the transcript never
 * carries a content-less message (e.g. an assistant turn that only ran tools).
 *
 * @param turns - prior conversation turns (role + text); omitted/all-empty yields `[]`
 * @returns the equivalent Pi agent messages, in order
 */
export const buildSeedMessages = (turns: readonly SeedTurn[] = []): AgentMessage[] =>
  turns
    .filter((turn) => turn.text.length > 0)
    .map(
      (turn): AgentMessage =>
        turn.role === 'user'
          ? { role: 'user', content: turn.text, timestamp: Date.now() }
          : fauxAssistantMessage(turn.text),
    )

type UIPart = TurnUIMessage['parts'][number]
type ToolResultMessage = Extract<AgentMessage, { role: 'toolResult' }>
type ToolOutputPart = Extract<UIPart, { toolCallId: string; state: 'output-available' | 'output-error' }>

const isToolOutputPart = (part: UIPart): part is ToolOutputPart =>
  part.type.startsWith('tool-') &&
  'state' in part &&
  (part.state === 'output-available' || part.state === 'output-error')

const isContentOutput = (output: unknown): output is Pick<ToolResultMessage, 'content' | 'details'> =>
  isRecord(output) && Array.isArray(output.content)

/** Rebuilds a Pi tool result; output that is not Pi's `{ content }` shape (ACP agents) becomes one JSON text block. */
const toToolResult = (part: ToolOutputPart): ToolResultMessage => {
  const base = {
    role: 'toolResult',
    toolCallId: part.toolCallId,
    toolName: part.type.slice(5),
    timestamp: Date.now(),
  } as const
  if (part.state === 'output-error') {
    return { ...base, content: [{ type: 'text', text: part.errorText }], isError: true }
  }
  if (isContentOutput(part.output)) {
    return { ...base, content: part.output.content, details: part.output.details, isError: false }
  }
  return { ...base, content: [{ type: 'text', text: JSON.stringify(part.output) }], isError: false }
}

/** Rebuilds one step (the parts after a `step-start`): an assistant message plus a result per tool call. */
const stepToMessages = (parts: readonly UIPart[]): AgentMessage[] => {
  const blocks = parts.flatMap((part): Array<TextContent | ToolCall> => {
    if (part.type === 'text') {
      return part.text ? [fauxText(part.text)] : []
    }
    if (!isToolOutputPart(part)) {
      return []
    }
    const input: unknown = part.input
    return [
      { type: 'toolCall', id: part.toolCallId, name: part.type.slice(5), arguments: isRecord(input) ? input : {} },
    ]
  })
  if (blocks.length === 0) {
    return []
  }
  const hasToolCalls = blocks.some((block) => block.type === 'toolCall')
  const assistant = fauxAssistantMessage(blocks, { stopReason: hasToolCalls ? 'toolUse' : 'stop' })
  return [assistant, ...parts.filter(isToolOutputPart).map(toToolResult)]
}

/**
 * Rebuilds Pi messages from stored app messages, the inverse of the turn mapping in
 * `turn-to-ui-message.ts`. An assistant message splits at each `step-start`. Reasoning
 * (providers reject unsigned thinking), tool calls without an output, empty steps and
 * unknown parts are dropped. Usage stays zero so Pi estimates the restored tokens.
 *
 * @param messages - stored messages in order, already cut after the latest compaction checkpoint
 * @returns the Pi messages to append to a session
 */
export const buildAgentHistory = (messages: readonly TurnUIMessage[]): AgentMessage[] =>
  messages.flatMap((message): AgentMessage[] => {
    if (message.role === 'user') {
      const text = message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
      return text ? [{ role: 'user', content: text, timestamp: Date.now() }] : []
    }
    if (message.role !== 'assistant') {
      return []
    }
    const steps = message.parts.reduce<UIPart[][]>(
      (acc, part) => (part.type === 'step-start' ? [...acc, []] : [...acc.slice(0, -1), [...(acc.at(-1) ?? []), part]]),
      [[]],
    )
    return steps.flatMap(stepToMessages)
  })

/** The latest surviving checkpoint bounds the history replayed after reload or regeneration. */
export const splitCompactedHistory = <T extends { metadata?: { contextCompaction?: CompactionCheckpoint } }>(
  messages: T[],
) => {
  const index = messages.findLastIndex((message) => message.metadata?.contextCompaction?.version === 1)
  return {
    compaction: index >= 0 ? messages[index].metadata?.contextCompaction : undefined,
    messages: messages.slice(index + 1),
  }
}
