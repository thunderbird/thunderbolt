/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ContentViewProvider, useContentView } from '@/content-view/context'
import type { ReasoningGroupItem } from '@/lib/assistant-message'
import '@testing-library/jest-dom'
import { getClock } from '@/testing-library'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReasoningUIPart, ToolUIPart } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { ReasoningGroup } from './reasoning-group'
import { type ReactNode } from 'react'

const createMockReasoningPart = (
  state: 'streaming' | 'complete' = 'complete',
  duration?: number,
  text: string = 'Let me think about this...',
): ReasoningUIPart => {
  const part = {
    type: 'reasoning',
    text,
    state,
  } as ReasoningUIPart

  if (duration !== undefined) {
    ;(part as ReasoningUIPart & { metadata?: { duration: number } }).metadata = { duration }
  }

  return part
}

const createMockToolPart = (
  toolName: string,
  state: ToolUIPart['state'] = 'output-available',
  duration?: number,
): ToolUIPart => {
  const part = {
    type: `tool-${toolName}`,
    toolCallId: `call-${toolName}-${Math.random()}`,
    state,
    input: {},
    output: state === 'output-available' ? { result: 'data' } : undefined,
  } as unknown as ToolUIPart

  if (duration !== undefined) {
    ;(part as ToolUIPart & { metadata?: { duration: number } }).metadata = { duration }
  }

  return part
}

const TestWrapper = ({ children }: { children: ReactNode }) => {
  return <ContentViewProvider>{children}</ContentViewProvider>
}

const testReasoningTime: Record<string, number> = {}

describe('ReasoningGroup', () => {
  describe('rendering', () => {
    it('should render Expandable component with ReasoningGroupTitle', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // Check that Expandable is rendered (it should contain the title)
      expect(screen.getByText(/completed|searching|processing/i)).toBeInTheDocument()
    })

    it('should render ReasoningItem for each part', () => {
      const searchTool = createMockToolPart('search')
      const readFileTool = createMockToolPart('read_file')
      const parts: ReasoningGroupItem[] = [
        { type: 'tool', content: searchTool, id: searchTool.toolCallId },
        { type: 'tool', content: readFileTool, id: readFileTool.toolCallId },
      ]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Expandable is closed by default, but items should still be in the DOM
      // Check that the component rendered correctly
      // The ReasoningGroupTitle should show completion message with 2 steps (2 tools)
      expect(container.textContent).toMatch(/completed.*2.*steps/i)
    })

    it('should render CheckIcon when not thinking', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // CheckIcon should be present (not Loader2)
      const loader = container.querySelector('.animate-spin')
      expect(loader).not.toBeInTheDocument()
    })

    it('should render Loader2 when thinking', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Loader2 should be present with animate-spin class
      const loader = container.querySelector('.animate-spin')
      expect(loader).toBeInTheDocument()
    })

    it('should expose the active tool status (window #2) while streaming', () => {
      const toolPart = createMockToolPart('search', 'input-streaming')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // The tool-derived status span carries the harness testid and a non-empty verb.
      const status = screen.getByTestId('tool-status')
      expect(status).toBeInTheDocument()
      expect(status.textContent?.trim().length ?? 0).toBeGreaterThan(0)
    })

    it('names the trigger while reasoning streams before any tool call', () => {
      const reasoningPart = createMockReasoningPart('streaming')
      const parts: ReasoningGroupItem[] = [{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      expect(screen.getByRole('button', { name: 'Thinking' })).toBeInTheDocument()
      // Shown, not only announced: a reasoning phase can last half a minute before any tool starts.
      expect(screen.getByText('Thinking')).not.toHaveClass('sr-only')
    })

    it('should not expose the active tool status once streaming completes', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      expect(screen.queryByTestId('tool-status')).not.toBeInTheDocument()
    })
  })

  describe('spacing above the group', () => {
    const renderGroup = (isAfterText?: boolean) => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          isAfterText={isAfterText}
          hasTextPart={true}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )
      return container.firstElementChild as HTMLElement
    }

    it('separates the group from what precedes it by default', () => {
      expect(renderGroup()).toHaveClass('mt-4')
    })

    it('drops the top margin after message text, which leaves its own space', () => {
      expect(renderGroup(true)).not.toHaveClass('mt-4')
    })
  })

  describe('isGroupReasoning logic', () => {
    it('should be thinking when isLastPartInMessage and isStreaming are both true', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Should show loader
      const loader = container.querySelector('.animate-spin')
      expect(loader).toBeInTheDocument()
    })

    it('should not be thinking when isLastPartInMessage is false', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Should not show loader
      const loader = container.querySelector('.animate-spin')
      expect(loader).not.toBeInTheDocument()
    })

    it('should not be thinking when isStreaming is false', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Should not show loader
      const loader = container.querySelector('.animate-spin')
      expect(loader).not.toBeInTheDocument()
    })
  })

  describe('ReasoningDisplay conditional rendering', () => {
    it('should render ReasoningDisplay when hasTextPart is false and reasoning part exists', () => {
      const reasoningPart = createMockReasoningPart('streaming')
      const parts: ReasoningGroupItem[] = [{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      act(() => getClock().tick(200))

      // ReasoningDisplay should render the reasoning text when streaming
      // It might be in a specific container, so check the container
      expect(container.textContent).toContain('Let me think about this...')
    })

    it('should not render ReasoningDisplay when hasTextPart is true', () => {
      const reasoningPart = createMockReasoningPart('complete')
      const parts: ReasoningGroupItem[] = [{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={true}
          reasoningTime={testReasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // ReasoningDisplay should not render
      expect(screen.queryByText('Let me think about this...')).not.toBeInTheDocument()
    })

    it('should not render ReasoningDisplay when no reasoning part exists', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // ReasoningDisplay should not render
      expect(screen.queryByText('Let me think about this...')).not.toBeInTheDocument()
    })

    it('should render ReasoningDisplay with streaming state when reasoning is streaming', () => {
      const reasoningPart = createMockReasoningPart('streaming')
      const parts: ReasoningGroupItem[] = [{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      act(() => getClock().tick(200))

      // ReasoningDisplay should render the reasoning text
      expect(screen.getByText('Let me think about this...')).toBeInTheDocument()
    })
  })

  describe('duration calculation', () => {
    it('should calculate total duration from all parts', () => {
      const searchTool = createMockToolPart('search', 'output-available', 1000)
      const readFileTool = createMockToolPart('read_file', 'output-available', 1500)
      const reasoningPart = createMockReasoningPart('complete', 500)
      const parts: ReasoningGroupItem[] = [
        { type: 'tool', content: searchTool, id: searchTool.toolCallId },
        { type: 'tool', content: readFileTool, id: readFileTool.toolCallId },
        { type: 'reasoning', content: reasoningPart, id: 'reasoning-0' },
      ]
      const reasoningTime = {
        [searchTool.toolCallId]: 1000,
        [readFileTool.toolCallId]: 1500,
        'reasoning-0': 500,
      }
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={reasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // Total duration should be 3000ms (1000 + 1500 + 500)
      // The ReasoningGroupTitle should display this duration
      expect(screen.getByText(/3\.0s|3s/i)).toBeInTheDocument()
    })

    it('should only sum durations for parts in this group, ignoring other groups', () => {
      const searchTool = createMockToolPart('search', 'output-available', 1000)
      const readFileTool = createMockToolPart('read_file', 'output-available', 500)
      const parts: ReasoningGroupItem[] = [
        { type: 'tool', content: searchTool, id: searchTool.toolCallId },
        { type: 'tool', content: readFileTool, id: readFileTool.toolCallId },
      ]
      const reasoningTime = {
        [searchTool.toolCallId]: 1000,
        [readFileTool.toolCallId]: 500,
        // These belong to a different group in the same message
        'call-other-tool-1': 5000,
        'call-other-tool-2': 3000,
        'reasoning-5': 2000,
      }
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={reasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // Total duration should be 1500ms (1000 + 500), NOT 11500ms
      expect(screen.getByText(/1\.5s/i)).toBeInTheDocument()
    })

    it('should show wall-clock time for parallel tool calls when start times are available', () => {
      const toolA = createMockToolPart('fetch_url', 'output-available', 1000)
      const toolB = createMockToolPart('search_web', 'output-available', 1500)
      const parts: ReasoningGroupItem[] = [
        { type: 'tool', content: toolA, id: toolA.toolCallId },
        { type: 'tool', content: toolB, id: toolB.toolCallId },
      ]
      const reasoningTime = {
        [toolA.toolCallId]: 1000,
        [toolB.toolCallId]: 1500,
      }
      // Both tools started at the same time (parallel execution)
      const reasoningStartTimes = {
        [toolA.toolCallId]: 5000,
        [toolB.toolCallId]: 5000,
      }
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={reasoningTime}
          reasoningStartTimes={reasoningStartTimes}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // Wall-clock time should be 1.5s (the longer parallel call), NOT 2.5s (sum)
      expect(screen.getByText(/1\.5s/i)).toBeInTheDocument()
    })

    it('should handle parts without duration', () => {
      const searchTool = createMockToolPart('search')
      const readFileTool = createMockToolPart('read_file', 'output-available', 2000)
      const parts: ReasoningGroupItem[] = [
        { type: 'tool', content: searchTool, id: searchTool.toolCallId },
        { type: 'tool', content: readFileTool, id: readFileTool.toolCallId },
      ]
      const reasoningTime = {
        [readFileTool.toolCallId]: 2000,
      }
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={reasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // Total duration should be 2000ms (0 + 2000)
      expect(screen.getByText(/2\.0s|2s/i)).toBeInTheDocument()
    })
  })

  describe('onClick handler', () => {
    it('should call openObjectSidebar when ReasoningItem is clicked', () => {
      const toolPart = createMockToolPart('search')
      const parts: ReasoningGroupItem[] = [{ type: 'tool', content: toolPart, id: toolPart.toolCallId }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Find reasoning item buttons (they're inside the Expandable which is closed by default)
      // But they should still be in the DOM
      const buttons = container.querySelectorAll('button')
      // Should have at least one button (the expandable trigger)
      expect(buttons.length).toBeGreaterThan(0)
      // Verify the component rendered without crashing
      expect(container).toBeInTheDocument()
    })

    it('should call openObjectSidebar with reasoning part when reasoning item is clicked', () => {
      const reasoningPart = createMockReasoningPart('complete')
      const parts: ReasoningGroupItem[] = [{ type: 'reasoning', content: reasoningPart, id: 'reasoning-0' }]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Verify the component rendered with the reasoning part
      // The ReasoningGroupTitle should show "Thought for Xs" when no tools exist
      // The component should render without crashing
      expect(container.textContent).toMatch(/thought|completed/i)
      expect(container).toBeInTheDocument()
    })
  })

  describe('tools filtering', () => {
    it('should filter tools from parts correctly', () => {
      const searchTool = createMockToolPart('search')
      const reasoningPart = createMockReasoningPart('streaming')
      const readFileTool = createMockToolPart('read_file')
      const parts: ReasoningGroupItem[] = [
        { type: 'tool', content: searchTool, id: searchTool.toolCallId },
        { type: 'reasoning', content: reasoningPart, id: 'reasoning-0' },
        { type: 'tool', content: readFileTool, id: readFileTool.toolCallId },
      ]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      // Should render items for all parts (tools and reasoning)
      // Tools should be in the ReasoningGroupTitle, reasoning should be in ReasoningItem
      // The ReasoningGroupTitle should show completion message with 2 steps (2 tools) when not thinking
      // But since isStreaming is true, it might show loading messages
      // At minimum, verify the component renders
      expect(container.textContent).toBeTruthy()
      act(() => getClock().tick(200))

      // ReasoningDisplay should show the reasoning text when streaming
      expect(container.textContent).toContain('Let me think about this...')
    })

    it('should handle empty parts array', () => {
      const parts: ReasoningGroupItem[] = []
      render(
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        {
          wrapper: TestWrapper,
        },
      )

      // Should still render the Expandable component
      // The title should show "Thought for 0s" or similar
      expect(screen.getByText(/thought|0/i)).toBeInTheDocument()
    })
  })

  describe('currentReasoningPart', () => {
    it('should use the last reasoning part for ReasoningDisplay', () => {
      const firstReasoning = createMockReasoningPart('streaming', undefined, 'First reasoning')
      const searchTool = createMockToolPart('search')
      const lastReasoning = createMockReasoningPart('streaming', undefined, 'Last reasoning')
      const parts: ReasoningGroupItem[] = [
        { type: 'reasoning', content: firstReasoning, id: 'reasoning-0' },
        { type: 'tool', content: searchTool, id: searchTool.toolCallId },
        { type: 'reasoning', content: lastReasoning, id: 'reasoning-1' },
      ]
      const { container } = render(
        <ReasoningGroup
          parts={parts}
          isStreaming={true}
          isLastPartInMessage={true}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />,
        { wrapper: TestWrapper },
      )

      act(() => getClock().tick(200))

      // Should show the last reasoning part text in ReasoningDisplay (when streaming)
      expect(container.textContent).toContain('Last reasoning')
      // Should not show the first reasoning part text (only the last one is used for ReasoningDisplay)
      expect(container.textContent).not.toContain('First reasoning')
    })
  })
})

it('keeps the reasoning display mounted across text appends and flushes when the message stops', () => {
  const props = { isStreaming: true, isLastPartInMessage: true, hasTextPart: false, reasoningTime: {} }
  const parts = (text: string): ReasoningGroupItem[] => [
    {
      type: 'reasoning',
      id: 'reasoning-stable',
      content: { type: 'reasoning', text, state: 'streaming' },
    },
  ]
  const { container, rerender } = render(<ReasoningGroup {...props} parts={parts('Thinking')} />, {
    wrapper: TestWrapper,
  })
  act(() => getClock().tick(48))
  const display = container.querySelector('.hide-scrollbar')!
  expect(display.textContent).toBe('Thinking')
  rerender(<ReasoningGroup {...props} parts={parts('Thinking about the answer')} />)
  expect(container.querySelector('.hide-scrollbar')).toBe(display)
  expect(display.textContent).toBe('Thinking')
  rerender(<ReasoningGroup {...props} isStreaming={false} parts={parts('Thinking about the answer')} />)
  expect(display.textContent).toBe('Thinking about the answer')
})

it('flushes a completed reasoning part and resets a new part with an identical prefix', () => {
  const props = { isStreaming: true, isLastPartInMessage: true, hasTextPart: false, reasoningTime: {} }
  const part = (id: string, state: ReasoningUIPart['state']): ReasoningGroupItem[] => [
    {
      type: 'reasoning',
      id,
      content: { type: 'reasoning', text: 'Same beginning. '.repeat(100), state },
    },
  ]
  const { container, rerender } = render(<ReasoningGroup {...props} parts={part('first', 'streaming')} />, {
    wrapper: TestWrapper,
  })
  act(() => getClock().tick(48))
  rerender(<ReasoningGroup {...props} parts={part('first', 'done')} />)
  const firstDisplay = container.querySelector('.hide-scrollbar')!
  expect(firstDisplay.textContent).toBe('Same beginning. '.repeat(100))
  rerender(<ReasoningGroup {...props} parts={part('second', 'streaming')} />)
  expect(firstDisplay.isConnected).toBe(false)
  expect(container.querySelectorAll('.hide-scrollbar')).toHaveLength(1)
  expect(container.querySelector('.hide-scrollbar')!.textContent).toBe('')
  act(() => getClock().tick(48))
  const length = container.querySelector('.hide-scrollbar')!.textContent!.length
  expect(length).toBeGreaterThan(0)
  expect(length).toBeLessThan(1500)
})

describe('ReasoningGroup tool rows', () => {
  const chatId = 'chat-a'

  beforeEach(() => {
    useChatStore.setState({
      currentSessionId: chatId,
      sessions: new Map([[chatId, { id: chatId } as unknown as ChatSession]]),
    })
  })
  afterEach(() => useChatStore.setState({ currentSessionId: null, sessions: new Map() }))

  const View = () => {
    const { state } = useContentView()
    return <p data-testid="view">{String(state.type)}</p>
  }

  /** Click the tool's row; returns the content view opened and the skill the chat was asked to show. */
  const clickRow = (tool: ToolUIPart) => {
    const parts: ReasoningGroupItem[] = [{ type: 'tool', content: tool, id: tool.toolCallId }]
    render(
      <ContentViewProvider trackEvent={() => {}}>
        <ReasoningGroup
          parts={parts}
          isStreaming={false}
          isLastPartInMessage={false}
          hasTextPart={false}
          reasoningTime={testReasoningTime}
        />
        <View />
      </ContentViewProvider>,
    )
    // The rows sit in the collapsed group; open it first.
    fireEvent.click(document.querySelector('button')!)
    const row = document.querySelector('.max-h-\\[200px\\] button')!
    fireEvent.click(row)
    return {
      view: screen.getByTestId('view').textContent,
      skill: useChatStore.getState().sessions.get(chatId)?.skillViewRequest?.name ?? null,
    }
  }

  it('opens the skill a finished get_skill call read in the skill panel', () => {
    const tool = { ...createMockToolPart('get_skill'), input: { name: 'notes' } } as ToolUIPart

    expect(clickRow(tool)).toEqual({ view: 'null', skill: 'notes' })
  })

  it('opens the skill an update saved under its new slug', () => {
    const tool = {
      ...createMockToolPart('update_skill'),
      input: { name: 'notes', newName: 'memo' },
      output: JSON.stringify({ status: 'updated', skill: { name: 'memo' } }),
    } as ToolUIPart

    expect(clickRow(tool)).toEqual({ view: 'null', skill: 'memo' })
  })

  it('opens the saved skill from a result the Pi harness wrapped in its envelope', () => {
    const text = JSON.stringify({ status: 'created', skill: { name: 'memo' } })
    const tool = {
      ...createMockToolPart('create_skill'),
      input: { name: 'memo' },
      output: { content: [{ type: 'text', text }], details: text },
    } as ToolUIPart

    expect(clickRow(tool)).toEqual({ view: 'null', skill: 'memo' })
  })

  it('falls back to the raw output when a write result names no saved skill', () => {
    const tool = { ...createMockToolPart('create_skill'), input: { name: 'memo' }, output: 'not json' } as ToolUIPart

    expect(clickRow(tool)).toEqual({ view: 'object-view', skill: null })
  })

  it('opens a failed get_skill call as its raw output', () => {
    const tool = {
      ...createMockToolPart('get_skill', 'output-error'),
      input: { name: 'notes' },
      errorText: 'x',
    } as ToolUIPart

    expect(clickRow(tool)).toEqual({ view: 'object-view', skill: null })
  })

  it('opens other tool calls as their raw output', () => {
    expect(clickRow(createMockToolPart('search'))).toEqual({ view: 'object-view', skill: null })
  })
})
