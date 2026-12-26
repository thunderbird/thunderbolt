/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { GroupedUIPart, ReasoningGroupUIPart } from '@/lib/assistant-message'
import type { ThunderboltUIMessage } from '@/types'
import type { ReasoningUIPart, TextUIPart, ToolUIPart } from 'ai'
import { describe, expect, it } from 'bun:test'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { getClock } from '@/testing-library'
import { ContentViewProvider } from '@/content-view/context'
import { AssistantMessage, mountMessageParts, StartupTiming } from './assistant-message'

const createReasoningPart = (text: string): ReasoningUIPart =>
  ({
    type: 'reasoning',
    text,
  }) as ReasoningUIPart

const createTextPart = (text: string): TextUIPart =>
  ({
    type: 'text',
    text,
  }) as TextUIPart

const createToolPart = (state: ToolUIPart['state'], toolName = 'search'): ToolUIPart =>
  ({
    type: `tool:${toolName}`,
    toolCallId: `call-${Math.random()}`,
    state,
    input: {},
    output: state === 'output-available' ? { result: 'data' } : undefined,
  }) as unknown as ToolUIPart

const createReasoningGroupPart = (
  items: Array<{ type: 'reasoning' | 'tool'; content: ReasoningUIPart | ToolUIPart; id: string }>,
): ReasoningGroupUIPart =>
  ({
    type: 'reasoning_group',
    items,
  }) as ReasoningGroupUIPart

const createdReport = (id: string) => ({
  id,
  filename: 'report.docx',
  mimeType: 'application/docx',
  size: 4,
  edited: false,
  savedAs: 'report.docx',
})

const createToolGroupPart = (tools: ToolUIPart[]): ReasoningGroupUIPart =>
  createReasoningGroupPart(tools.map((tool) => ({ type: 'tool' as const, content: tool, id: tool.toolCallId })))

describe('mountMessageParts', () => {
  const testMessageId = 'test-message-id'
  const testReasoningTime: Record<string, number> = {}

  describe('empty parts', () => {
    it('renders synthetic loading part when no parts exist', () => {
      const result = mountMessageParts([], true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
      // Check that it's the synthetic loading component by checking the result structure
      expect(result[0]).toBeDefined()
    })
  })

  describe('reasoning parts', () => {
    it('renders reasoning part', () => {
      const reasoningPart = createReasoningPart('Let me think about this...')
      const parts: GroupedUIPart[] = [
        createReasoningGroupPart([{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]),
      ]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
      expect(result[0]).toBeDefined()
    })
  })

  describe('text parts', () => {
    it('gives every text part the message-wide asks and its own offset once streaming ends', () => {
      const ask = (prompt: string) =>
        `<widget:ask mode="single" prompt="${prompt}" options='[{"id":"a","text":"A","isCorrect":true},{"id":"b","text":"B"}]' />`
      const toolGroup = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [
        createTextPart(`${ask('Q1')}\n${ask('Q2')}`),
        toolGroup,
        createTextPart(ask('Q3')),
      ]
      const textProps = (result: ReturnType<typeof mountMessageParts>) =>
        result
          .map(
            (element) => (element as { props: { children: { props: Record<string, unknown> } } }).props.children.props,
          )
          .filter((props) => 'askOffset' in props)

      const done = textProps(mountMessageParts(parts, false, testMessageId, testReasoningTime))
      expect(done.map((props) => props.askOffset)).toEqual([0, 2])
      expect((done[0].messageAsks as { prompt: string }[]).map((a) => a.prompt)).toEqual(['Q1', 'Q2', 'Q3'])
      expect(done[1].messageAsks).toBe(done[0].messageAsks)

      const streaming = textProps(mountMessageParts(parts, true, testMessageId, testReasoningTime))
      expect(streaming.map((props) => props.messageAsks)).toEqual([undefined, undefined])
      expect(done.map((props) => props.hasReply)).toEqual([false, false])

      const replied = mountMessageParts(
        parts,
        false,
        testMessageId,
        testReasoningTime,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      )
      expect(textProps(replied).map((props) => props.hasReply)).toEqual([true, true])
    })

    it('renders text part', () => {
      const parts: GroupedUIPart[] = [createTextPart('Hello world')]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
      expect(result[0]).toBeDefined()
    })

    it('detects text part presence for tool group logic', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup, createTextPart('Response text')]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(2)
      // Both parts should be rendered
      expect(result[0]).toBeDefined()
      expect(result[1]).toBeDefined()
    })
  })

  describe('tool groups', () => {
    it('renders tool group with single tool', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
      expect(result[0]).toBeDefined()
    })

    it('renders tool group with multiple tools', () => {
      const toolGroup = createToolGroupPart([
        createToolPart('output-available', 'search'),
        createToolPart('output-available', 'fetch_content'),
        createToolPart('output-available', 'get_weather'),
      ])
      const parts: GroupedUIPart[] = [toolGroup]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
      expect(result[0]).toBeDefined()
    })

    it('passes isStreaming prop to tool group', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup]
      const streamingResult = mountMessageParts(parts, true, testMessageId, testReasoningTime)
      const notStreamingResult = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(streamingResult[0]).toBeDefined()
      expect(notStreamingResult[0]).toBeDefined()
      // Both should render but with different props
    })

    it('correctly identifies last part in message', () => {
      const toolGroup1 = createToolGroupPart([createToolPart('output-available')])
      const toolGroup2 = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup1, toolGroup2]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(2)
      // Both tool groups should render
      expect(result[0]).toBeDefined()
      expect(result[1]).toBeDefined()
    })

    it('passes hasTextInMessage flag when text part exists', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup, createTextPart('Some text')]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(2)
    })

    it('does not set hasTextInMessage when only tools exist', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
    })
  })

  describe('mixed part types', () => {
    it('renders multiple different part types in order', () => {
      const reasoningPart = createReasoningPart('Thinking...')
      const parts: GroupedUIPart[] = [
        createReasoningGroupPart([{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]),
        createToolGroupPart([createToolPart('output-available')]),
        createTextPart('Here is the result'),
      ]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(3)
      expect(result[0]).toBeDefined()
      expect(result[1]).toBeDefined()
      expect(result[2]).toBeDefined()
    })

    it('handles complex message with reasoning, tools, and text', () => {
      const reasoningPart = createReasoningPart('Let me search for that')
      const parts: GroupedUIPart[] = [
        createReasoningGroupPart([{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]),
        createToolGroupPart([
          createToolPart('output-available', 'search'),
          createToolPart('output-available', 'fetch_content'),
        ]),
        createTextPart('Based on the search results, I found...'),
      ]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(3)
    })

    it('handles message with only reasoning and text (no tools)', () => {
      const reasoningPart = createReasoningPart('Thinking...')
      const parts: GroupedUIPart[] = [
        createReasoningGroupPart([{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]),
        createTextPart('Direct answer'),
      ]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(2)
    })
  })

  describe('streaming states', () => {
    it('handles streaming message with incomplete tools', () => {
      const toolGroup = createToolGroupPart([
        createToolPart('output-available'),
        createToolPart('input-streaming'), // Still loading
      ])
      const parts: GroupedUIPart[] = [toolGroup]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
    })

    it('handles streaming message with completed tools but no text yet', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available'), createToolPart('output-available')])
      const parts: GroupedUIPart[] = [toolGroup]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
      // Should show loading indicator for next action
    })

    it('handles non-streaming message with all parts complete', () => {
      const parts: GroupedUIPart[] = [
        createToolGroupPart([createToolPart('output-available')]),
        createTextPart('Complete response'),
      ]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(2)
    })
  })

  describe('edge cases', () => {
    it('handles tool group with errored tools', () => {
      const toolGroup = createToolGroupPart([createToolPart('output-available'), createToolPart('output-error')])
      const parts: GroupedUIPart[] = [toolGroup]
      const result = mountMessageParts(parts, true, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
    })

    it('handles message with only reasoning', () => {
      const reasoningPart = createReasoningPart('Just thinking out loud...')
      const parts: GroupedUIPart[] = [
        createReasoningGroupPart([{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]),
      ]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
    })

    it('handles message with only tools (no text or reasoning)', () => {
      const parts: GroupedUIPart[] = [createToolGroupPart([createToolPart('output-available')])]
      const result = mountMessageParts(parts, false, testMessageId, testReasoningTime)

      expect(result).toHaveLength(1)
    })
  })
})

describe('AssistantMessage actions', () => {
  it('renders the last-assistant action beside the copy button', () => {
    const message: ThunderboltUIMessage = {
      id: 'assistant-1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Response' }],
    }

    render(
      <AssistantMessage
        message={message}
        isStreaming={false}
        isLastAssistantMessage
        lastAssistantAction={<button type="button">Share transcript</button>}
      />,
    )

    const copyButton = screen.getByRole('button', { name: 'Copy message' })
    const shareButton = screen.getByRole('button', { name: 'Share transcript' })
    expect(copyButton.parentElement).toBe(shareButton.parentElement)

    cleanup()
  })
})

describe('AssistantMessage attachments', () => {
  it('shows the files an imported reply carries, beside its text', () => {
    const message: ThunderboltUIMessage = {
      id: 'assistant-imported',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Here it is' },
        { type: 'data-attachment', data: { localFileId: 'file-1', filename: 'notes.txt', mimeType: 'text/plain' } },
      ],
    }
    render(
      <ContentViewProvider>
        <AssistantMessage message={message} isStreaming={false} />
      </ContentViewProvider>,
    )
    expect(screen.getByText('notes.txt')).toBeInTheDocument()
    expect(screen.getByText('Here it is')).toBeInTheDocument()
    cleanup()
  })
})

describe('Office activity during a streaming reply', () => {
  const writing: ToolUIPart = {
    type: 'tool-run_office_script',
    toolCallId: 'office',
    state: 'input-streaming',
    input: undefined,
  }
  const running: ToolUIPart = { ...writing, state: 'input-available', input: {} }
  const search: ToolUIPart = { type: 'tool-search', toolCallId: 'search', state: 'input-available', input: {} }
  const saved: ToolUIPart = {
    ...running,
    toolCallId: 'saved',
    state: 'output-available',
    output: { ok: true, files: [createdReport('f1')], logs: '' },
  }
  it('keeps an expanded tool group focused when a later save folds a preceding chip', async () => {
    const parts = [saved, createTextPart('Checking the report.'), search]
    const reply = (parts: ThunderboltUIMessage['parts']) => (
      <ContentViewProvider>
        <AssistantMessage message={{ id: 'office', role: 'assistant', parts }} isStreaming />
      </ContentViewProvider>
    )
    const { rerender } = render(reply(parts))
    await act(async () => void (await getClock().runAllAsync()))
    const trigger = screen.getByTestId('tool-status').closest('button')!
    fireEvent.click(trigger)
    trigger.focus()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    rerender(
      reply([
        ...parts,
        {
          ...saved,
          toolCallId: 'resave',
          output: { ok: true, files: [createdReport('f2')] },
        },
      ]),
    )
    await act(async () => void (await getClock().runAllAsync()))
    expect(screen.getByTestId('tool-status').closest('button')).toHaveAttribute('aria-expanded', 'true')
    expect(document.activeElement).toBe(trigger)
  })

  const scenarios: [string, ThunderboltUIMessage['parts']][] = [
    ['text followed by a tool whose input is streaming', [createTextPart('Working.'), writing]],
    [
      'a completed search after two unfinished calls',
      [search, writing, { ...search, toolCallId: 'done', state: 'output-available', output: {} }],
    ],
    ['a file chip after a still-running call', [running, saved]],
    ['text after a still-running call', [running, createTextPart('Working.')]],
  ]
  it.each(scenarios)('shows Creating file… for %s', async (_, parts) => {
    render(
      <ContentViewProvider>
        <AssistantMessage message={{ id: 'office', role: 'assistant', parts }} isStreaming />
      </ContentViewProvider>,
    )
    await act(async () => void (await getClock().runAllAsync()))
    expect(screen.getByRole('button', { name: 'Creating file…' })).toBeVisible()
    expect(screen.queryByText(/Completed/)).toBeNull()
  })
})

it('keeps a finished office run as a step, with the chips of its files after the group', async () => {
  const message: ThunderboltUIMessage = {
    id: 'office',
    role: 'assistant',
    parts: [
      {
        type: 'tool-run_office_script',
        toolCallId: 'office-call',
        state: 'output-available',
        input: { script: 'saveFile()' },
        output: { ok: true, files: [createdReport('f1')], logs: '' },
      },
      { type: 'text', text: 'Done' },
    ],
  }
  const { container } = render(
    <ContentViewProvider>
      <AssistantMessage message={message} isStreaming={false} />
    </ContentViewProvider>,
  )
  await act(async () => void (await getClock().runAllAsync()))

  const group = screen.getByText(/Completed 1 step/).closest('.tool-invocation-card')
  expect(group).not.toBeNull()
  expect(group?.textContent).not.toContain('report.docx')
  expect(container.textContent).toContain('report.docx')

  fireEvent.click(screen.getByText(/Completed 1 step/))
  await act(async () => void (await getClock().runAllAsync()))
  expect(group?.textContent).toContain('Run Office Script')
  cleanup()
})

it('passes message streaming lifecycle to the real text renderer', () => {
  const text = 'Full response. '.repeat(100)
  const parts: GroupedUIPart[] = [{ type: 'text', text, state: 'streaming' }]
  const { container, rerender } = render(<>{mountMessageParts(parts, true, 'stream', {})}</>)
  expect(container.textContent).toBe('')
  act(() => getClock().tick(48))
  expect(container.textContent!.length).toBeGreaterThan(0)
  expect(container.textContent!.length).toBeLessThan(text.length)
  rerender(<>{mountMessageParts(parts, false, 'stream', {})}</>)
  expect(container.textContent).toBe(text.trim())
})

it('renders an ACP compaction row between the surrounding assistant text', () => {
  const message: ThunderboltUIMessage = {
    id: 'remote',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Before compaction' },
      {
        type: 'data-acp-compaction',
        id: 'event',
        data: { agentId: 'agent', sessionId: 's', compactionId: 'c', status: 'completed' },
      },
      { type: 'text', text: 'After compaction' },
    ],
  }
  const { container } = render(
    <ContentViewProvider>
      <AssistantMessage message={message} isStreaming={false} />
    </ContentViewProvider>,
  )
  expect(container.textContent).toContain('Before compactionCompactedAfter compaction')
  cleanup()
})

describe('startup timing UI', () => {
  it('shows TTFB, first token and setup as separate timings', () => {
    render(<StartupTiming timing={{ firstByteMs: 1250, firstTokenMs: 2500, requestStartMs: 400 }} />)
    expect(screen.getByText(/TTFB:/)).toBeInTheDocument()
    expect(screen.getByText(/First token:/)).toBeInTheDocument()
    expect(screen.getByText(/Setup:/)).toBeInTheDocument()
  })
  it('does not invent measurements for older or incomplete replies', () => {
    const { rerender } = render(<StartupTiming timing={undefined} />)
    expect(screen.queryByTestId('startup-timing')).toBeNull()
    rerender(<StartupTiming timing={{ firstTokenMs: 0 }} />)
    expect(screen.queryByText(/TTFB:/)).toBeNull()
    expect(screen.getByText(/First token:/)).toBeInTheDocument()
  })
})
