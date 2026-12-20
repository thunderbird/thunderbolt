/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai'
import { buildAgentHistory, splitCompactedHistory } from './seed-history.ts'
import { toAssistantUIMessage, toUserUIMessage, type TurnUIMessage } from './turn-to-ui-message.ts'

type ToolResult = Extract<AgentMessage, { role: 'toolResult' }>

const toolResult = (
  toolCallId: string,
  toolName: string,
  text: string,
  options: { isError?: boolean; details?: unknown } = {},
): ToolResult => ({
  role: 'toolResult',
  toolCallId,
  toolName,
  content: [{ type: 'text', text }],
  details: options.details,
  isError: options.isError ?? false,
  timestamp: 0,
})

const user = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: 0 })

/** What the database hands back: parts and metadata survive a JSON column. */
const throughJson = <T>(value: T): T => JSON.parse(JSON.stringify(value))

/** Drops the fields a rebuild cannot reproduce (clock, usage) so messages compare by content. */
const comparable = (messages: AgentMessage[]) =>
  messages.map((message) => {
    if (message.role === 'assistant') {
      return { role: message.role, content: message.content, stopReason: message.stopReason }
    }
    if (message.role === 'toolResult') {
      const { timestamp: _timestamp, ...rest } = message
      return rest
    }
    return message.role === 'user' ? { role: message.role, content: message.content } : message
  })

const withoutThinking = (messages: AgentMessage[]): AgentMessage[] =>
  messages.map((message) =>
    message.role === 'assistant'
      ? { ...message, content: message.content.filter((block) => block.type !== 'thinking') }
      : message,
  )

const bashCall = fauxToolCall('bash', { command: 'ls' }, { id: 'call-1' })
const readCall = fauxToolCall('read', { path: 'a.ts' }, { id: 'call-2' })
const editCall = fauxToolCall('edit', { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] }, { id: 'call-3' })
const writeCall = fauxToolCall('write', { path: 'b.ts', content: 'x' }, { id: 'call-4' })
const fetchCall = fauxToolCall('webfetch', { url: 'https://example.com' }, { id: 'call-5' })

/** One run: tool use across several steps, then a steer prompt answered in a later step. */
const run = (): AgentMessage[] => [
  user('list files and fix a.ts'),
  fauxAssistantMessage([fauxThinking('plan'), fauxText('Looking.'), bashCall, readCall], { stopReason: 'toolUse' }),
  toolResult('call-1', 'bash', 'a.ts\nb.ts'),
  toolResult('call-2', 'read', 'const a = 1'),
  fauxAssistantMessage([editCall, writeCall], { stopReason: 'toolUse' }),
  toolResult('call-3', 'edit', 'Edited a.ts', { details: { diff: '-a\n+b' } }),
  toolResult('call-4', 'write', 'permission denied', { isError: true }),
  user('also check the docs'),
  fauxAssistantMessage([fetchCall], { stopReason: 'toolUse' }),
  toolResult('call-5', 'webfetch', '<h1>Docs</h1>'),
  fauxAssistantMessage('All done.'),
]

/** Maps a run the way the recorder will: split at user messages, one assistant message per stretch. */
const toUiMessages = (messages: AgentMessage[]): TurnUIMessage[] => {
  const ui: TurnUIMessage[] = []
  let stretch: AgentMessage[] = []
  const flush = () => {
    if (stretch.length > 0) {
      ui.push(toAssistantUIMessage(`a${ui.length}`, stretch, { contextTokens: 10 }))
    }
    stretch = []
  }
  for (const message of messages) {
    if (message.role === 'user') {
      flush()
      ui.push(toUserUIMessage(`u${ui.length}`, typeof message.content === 'string' ? message.content : ''))
      continue
    }
    stretch.push(message)
  }
  flush()
  return ui
}

describe('toAssistantUIMessage', () => {
  const [, firstStretch] = toUiMessages(run())

  it('emits a step per assistant message with reasoning, text and tool parts in order', () => {
    expect(firstStretch.parts.map((part) => part.type)).toEqual([
      'step-start',
      'reasoning',
      'text',
      'tool-bash',
      'tool-read',
      'step-start',
      'tool-edit',
      'tool-write',
    ])
    expect(firstStretch.parts[1]).toEqual({ type: 'reasoning', text: 'plan', state: 'done' })
  })

  it('keeps the Pi result shape as output and maps failures to output-error', () => {
    expect(firstStretch.parts[3]).toEqual({
      type: 'tool-bash',
      toolCallId: 'call-1',
      state: 'output-available',
      input: { command: 'ls' },
      output: { content: [{ type: 'text', text: 'a.ts\nb.ts' }], details: undefined },
    })
    expect(firstStretch.parts[6]).toMatchObject({ output: { details: { diff: '-a\n+b' } } })
    expect(firstStretch.parts[7]).toEqual({
      type: 'tool-write',
      toolCallId: 'call-4',
      state: 'output-error',
      input: { path: 'b.ts', content: 'x' },
      errorText: 'permission denied',
    })
  })

  it('carries the metadata and omits tool calls that have no result', () => {
    const message = toAssistantUIMessage('m', [fauxAssistantMessage([bashCall], { stopReason: 'toolUse' })], {
      contextTokens: 5,
    })
    expect(message.metadata).toEqual({ contextTokens: 5 })
    expect(message.parts).toEqual([{ type: 'step-start' }])
  })
})

describe('buildAgentHistory', () => {
  it('round-trips a run, minus thinking blocks, with mid-turn user messages in place', () => {
    const messages = run()
    const rebuilt = buildAgentHistory(throughJson(toUiMessages(messages)))
    expect(comparable(rebuilt)).toEqual(comparable(withoutThinking(messages)))
  })

  it('keeps tool result content and isError', () => {
    const rebuilt = buildAgentHistory(throughJson(toUiMessages(run())))
    const results = rebuilt.filter((message): message is ToolResult => message.role === 'toolResult')
    expect(results.map((result) => [result.toolCallId, result.isError, result.content])).toEqual([
      ['call-1', false, [{ type: 'text', text: 'a.ts\nb.ts' }]],
      ['call-2', false, [{ type: 'text', text: 'const a = 1' }]],
      ['call-3', false, [{ type: 'text', text: 'Edited a.ts' }]],
      ['call-4', true, [{ type: 'text', text: 'permission denied' }]],
      ['call-5', false, [{ type: 'text', text: '<h1>Docs</h1>' }]],
    ])
    expect(results[2].details).toEqual({ diff: '-a\n+b' })
  })

  it('marks steps that called tools as toolUse and the rest as stop', () => {
    const rebuilt = buildAgentHistory(toUiMessages(run()))
    const reasons = rebuilt.flatMap((message) => (message.role === 'assistant' ? [message.stopReason] : []))
    expect(reasons).toEqual(['toolUse', 'toolUse', 'toolUse', 'stop'])
  })

  it('drops unfinished tool parts, empty steps, reasoning-only steps and unknown parts', () => {
    const message: TurnUIMessage = {
      id: 'a',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'reasoning', text: 'thinking', state: 'done' },
        { type: 'step-start' },
        { type: 'text', text: 'Partial', state: 'done' },
        { type: 'tool-bash', toolCallId: 'c', state: 'input-available', input: { command: 'ls' } },
        { type: 'step-start' },
        { type: 'step-start' },
        { type: 'text', text: 'Done' },
        { type: 'source-url', sourceId: 's', url: 'https://example.com' },
      ],
    }
    expect(comparable(buildAgentHistory([message]))).toEqual(
      comparable([fauxAssistantMessage('Partial'), fauxAssistantMessage('Done')]),
    )
  })

  it('turns output that is not a Pi result into one JSON text block', () => {
    const message: TurnUIMessage = {
      id: 'a',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'tool-search', toolCallId: 'c', state: 'output-available', input: { q: 'x' }, output: { hits: [1] } },
      ],
    }
    const [, result] = buildAgentHistory([message])
    expect(result).toMatchObject({
      role: 'toolResult',
      content: [{ type: 'text', text: '{"hits":[1]}' }],
      isError: false,
    })
  })

  it('skips user messages with no text', () => {
    expect(buildAgentHistory([{ id: 'u', role: 'user', parts: [] }])).toEqual([])
  })
})

describe('splitCompactedHistory', () => {
  const checkpoint = { version: 1 as const, summary: 's', tokensBefore: 9, contextTokens: 1, retainedTail: [] }

  it('cuts after the latest checkpoint and carries it', () => {
    const [u0, a0] = toUiMessages(run())
    const compacted: TurnUIMessage = { ...a0, metadata: { contextCompaction: checkpoint } }
    const next = toUserUIMessage('next', 'continue')
    expect(splitCompactedHistory([u0, compacted, next])).toEqual({ compaction: checkpoint, messages: [next] })
  })

  it('returns everything when there is no checkpoint', () => {
    const messages = toUiMessages(run())
    expect(splitCompactedHistory(messages)).toEqual({ compaction: undefined, messages })
  })
})
