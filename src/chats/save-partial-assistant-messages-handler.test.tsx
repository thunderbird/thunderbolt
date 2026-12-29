/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getMessage, saveStreamingAssistantMessage } from '@/dal/chat-messages'
import { getDb } from '@/db/database'
import { chatThreadsTable } from '@/db/tables'
import { setupTestDatabase, teardownTestDatabase, resetTestDatabase } from '@/dal/test-utils'
import { createMockChatInstance, createMockUseChat, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { getClock } from '@/testing-library'
import type { ThunderboltUIMessage } from '@/types'
import { act, cleanup, render } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { Chat } from '@ai-sdk/react'
import type { ChatStatus } from 'ai'
import { Profiler } from 'react'
import { messageBookkeepingThrottleMs } from './chat-throttle'
import { SavePartialAssistantMessagesHandler, streamingSaveThrottleMs } from './save-partial-assistant-messages-handler'

type StreamingSaveParams = { threadId: string; message: ThunderboltUIMessage; parentId: string | null }

/** Exercise the SDK's real status subscriptions without starting a network request. */
class StreamingChat extends Chat<ThunderboltUIMessage> {
  transition = (status: ChatStatus) => this.setStatus({ status })
}

/** Flip a mock chat instance's read-only `status` for a rerender. */
const setStatus = (instance: ReturnType<typeof createMockChatInstance>, status: 'streaming' | 'ready' | 'error') => {
  ;(instance as unknown as { status: string }).status = status
}

describe('SavePartialAssistantMessagesHandler', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(() => {
    // Reset store state before each test
    resetStore()
  })

  afterEach(async () => {
    // Cleanup rendered components before resetting store to prevent errors during unmount
    cleanup()
    // Reset store state after each test
    resetStore()
    await resetTestDatabase()
  })

  it.each(['ready', 'error'] as const)(
    'coalesces SDK deltas and cancels pending partial saves immediately on %s',
    async (terminalStatus) => {
      const userMessage: ThunderboltUIMessage = { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }
      const assistantMessage = (text: string): ThunderboltUIMessage => ({
        id: 'answer-1',
        role: 'assistant',
        parts: [{ type: 'text', text }],
      })
      const chatInstance = new StreamingChat({ messages: [userMessage, assistantMessage('partial')] })
      chatInstance.transition('streaming')
      hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
      const saveStreamingMessage = mock((_params: StreamingSaveParams) => Promise.resolve())
      const onRender = mock(() => {})
      render(
        <Profiler id="partial-save" onRender={onRender}>
          <SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />
        </Profiler>,
        { wrapper: createQueryTestWrapper() },
      )
      const initialRenders = onRender.mock.calls.length
      expect(saveStreamingMessage).toHaveBeenCalledTimes(1)

      for (let token = 1; token <= 30; token++) {
        await act(async () => {
          chatInstance.messages = [userMessage, assistantMessage('x'.repeat(token))]
          await getClock().tickAsync(10)
        })
      }
      expect(onRender.mock.calls.length - initialRenders).toBeLessThanOrEqual(5)

      const completeMessage = assistantMessage('Complete response')
      await act(async () => {
        chatInstance.messages = [userMessage, completeMessage]
        chatInstance.transition(terminalStatus)
      })
      const savesAtFinish = saveStreamingMessage.mock.calls.length
      expect(chatInstance.messages.at(-1)).toEqual(completeMessage)
      await act(async () => {
        await getClock().tickAsync(streamingSaveThrottleMs + 100)
      })
      // This must hold before the messages throttle expires as well: the final
      // save owned by onFinish cannot be overwritten by a queued older partial.
      expect(saveStreamingMessage).toHaveBeenCalledTimes(savesAtFinish)
    },
  )

  it.each(['unmount', 'next turn'] as const)('does not flush an older SDK snapshot after %s', async (boundary) => {
    const user: ThunderboltUIMessage = { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }
    const partial = (text: string): ThunderboltUIMessage => ({
      id: 'answer-1',
      role: 'assistant',
      parts: [{ type: 'text', text }],
    })
    const chatInstance = new StreamingChat({ messages: [user, partial('initial')] })
    chatInstance.transition('streaming')
    hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
    const saveStreamingMessage = mock((_params: StreamingSaveParams) => Promise.resolve())
    const view = render(<SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />, {
      wrapper: createQueryTestWrapper(),
    })

    // Queue a database save and then a separate throttled SDK notification.
    for (const text of ['queued save', 'queued notification']) {
      await act(async () => {
        chatInstance.messages = [user, partial(text)]
        await getClock().tickAsync(10)
      })
    }
    expect(saveStreamingMessage).toHaveBeenCalledTimes(1)

    if (boundary === 'unmount') {
      view.unmount()
      await act(async () => {
        await getClock().tickAsync(streamingSaveThrottleMs + 100)
      })
      expect(saveStreamingMessage).toHaveBeenCalledTimes(1)
      return
    }

    const nextUser = { ...user, id: 'user-2' }
    const nextAnswer = { ...partial('next answer'), id: 'answer-2' }
    await act(async () => {
      chatInstance.transition('ready')
    })
    await act(async () => {
      chatInstance.messages = [user, partial('complete'), nextUser]
      chatInstance.transition('submitted')
    })
    await act(async () => {
      chatInstance.messages = [...chatInstance.messages, nextAnswer]
      chatInstance.transition('streaming')
      await getClock().tickAsync(streamingSaveThrottleMs)
    })
    expect(saveStreamingMessage.mock.calls.map(([params]) => params)).toEqual([
      { threadId: 'thread-1', message: partial('initial'), parentId: user.id },
      { threadId: 'thread-1', message: nextAnswer, parentId: nextUser.id },
    ])
  })

  it('persists legacy render_html when it is the only recoverable part', async () => {
    const legacy = {
      type: 'tool-render_html',
      toolCallId: 'html',
      state: 'input-streaming',
      input: { html: '<p>Partial' },
    } as const
    const message: ThunderboltUIMessage = { id: 'm1', role: 'assistant', parts: [legacy] }
    const chatInstance = new StreamingChat({ messages: [message] })
    chatInstance.transition('streaming')
    hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
    const db = getDb()
    await db.insert(chatThreadsTable).values({ id: 'thread-1', title: 'Test', isEncrypted: 0 })
    const saveStreamingMessage = mock(({ threadId, message, parentId }: StreamingSaveParams) =>
      saveStreamingAssistantMessage(db, threadId, message, parentId),
    )
    render(<SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />, {
      wrapper: createQueryTestWrapper(),
    })

    await saveStreamingMessage.mock.results[0]?.value
    expect((await getMessage(db, message.id))?.parts).toEqual([legacy])
  })

  it('keeps a marked tool once its input is available', () => {
    const writing = {
      type: 'tool-run_office_script',
      toolCallId: 'office',
      state: 'input-streaming',
      input: undefined,
      toolMetadata: { piInputHeader: true },
    } as const
    const dynamic = { ...writing, type: 'dynamic-tool', toolName: 'custom', toolCallId: 'custom' } as const
    const ready = {
      ...writing,
      toolCallId: 'ready',
      state: 'input-available',
      input: { script: 'saveFile()' },
    } as const
    const message: ThunderboltUIMessage = { id: 'm1', role: 'assistant', parts: [writing, ready, dynamic] }
    const chatInstance = new StreamingChat({ messages: [message] })
    chatInstance.transition('streaming')
    hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
    const saveStreamingMessage = mock((_params: StreamingSaveParams) => Promise.resolve())
    render(<SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />, {
      wrapper: createQueryTestWrapper(),
    })

    expect(saveStreamingMessage.mock.calls[0][0].message.parts).toEqual([ready])
    expect(chatInstance.messages[0].parts).toEqual([writing, ready, dynamic])
  })

  it('keeps a 120 s, 20-step agent turn within the write and upload budget', async () => {
    const threadId = 'thread-1'
    const user: ThunderboltUIMessage = { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Go' }] }
    const stepCount = 20
    const stepSeconds = 6
    const toolOutput = 'o'.repeat(9_500)
    const stepParts = (step: number, text: string): ThunderboltUIMessage['parts'] => [
      { type: 'step-start' },
      {
        type: 'tool-search',
        toolCallId: `call-${step}`,
        state: 'output-available',
        input: { query: `step ${step}` },
        output: toolOutput,
      } as ThunderboltUIMessage['parts'][number],
      { type: 'text', text },
    ]
    const assistantAt = (step: number, second: number): ThunderboltUIMessage => ({
      id: 'answer-1',
      role: 'assistant',
      parts: Array.from({ length: step }, (_, index) =>
        stepParts(index, index === step - 1 ? 't'.repeat(100 * (second + 1)) : 't'.repeat(100 * stepSeconds)),
      ).flat(),
    })

    const chatInstance = new StreamingChat({ messages: [user, assistantAt(1, 0)] })
    chatInstance.transition('streaming')
    hydrateStore({ chatInstance, chatThread: null, id: threadId, selectedModel: null, triggerData: null })
    const db = getDb()
    await db.insert(chatThreadsTable).values({ id: threadId, title: 'Test', isEncrypted: 0 })

    let writes = 0
    let serializedPartsBytes = 0
    const saveStreamingMessage = async ({ threadId, message, parentId }: StreamingSaveParams) => {
      writes++
      serializedPartsBytes += JSON.stringify(message.parts).length
      await saveStreamingAssistantMessage(db, threadId, message, parentId)
    }
    render(<SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />, {
      wrapper: createQueryTestWrapper(),
    })

    for (let second = 0; second < stepCount * stepSeconds; second++) {
      const step = Math.floor(second / stepSeconds) + 1
      await act(async () => {
        chatInstance.messages = [user, assistantAt(step, second % stepSeconds)]
        await getClock().tickAsync(1000)
      })
    }

    // The final save onFinish performs; the user prompt row is not counted.
    const finalMessage = assistantAt(stepCount, stepSeconds - 1)
    await act(async () => {
      chatInstance.messages = [user, finalMessage]
      chatInstance.transition('ready')
    })
    await saveStreamingMessage({ threadId, message: finalMessage, parentId: user.id })

    const finalBytes = JSON.stringify(finalMessage.parts).length
    const writeBudget = 20 + 24 + 1 // ticket: steps + ceil(120 s / 5 s) + final
    const k = 30
    expect(finalBytes).toBeGreaterThanOrEqual(190_000)
    // The throttle fired between step boundaries, so this is not just one write per step.
    expect(writes).toBeGreaterThan(20)
    expect(writes).toBeLessThanOrEqual(writeBudget)
    // The serialized `parts` argument is a proxy for upload bytes, not the upload bytes themselves.
    expect(serializedPartsBytes).toBeLessThanOrEqual(k * finalBytes)
  })

  it('should render children without modification', () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const mockChatInstance = createMockChatInstance()
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    const { container } = render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        <div data-testid="child">Test Child</div>
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    expect(container.querySelector('[data-testid="child"]')).toBeInTheDocument()
    expect(container.textContent).toBe('Test Child')
  })

  it.each(['ready', 'error'] as const)('should not save messages when status is %s', async (status) => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, status)
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    await act(async () => {
      await getClock().tickAsync(600)
    })

    expect(mockSaveStreamingMessage).not.toHaveBeenCalled()
  })

  it('should not save messages when latest message is not from assistant', async () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    await act(async () => {
      await getClock().tickAsync(600)
    })

    expect(mockSaveStreamingMessage).not.toHaveBeenCalled()
  })

  it.each([
    { parts: [] },
    { parts: [{ type: 'step-start' }] },
    {
      parts: [
        { type: 'step-start' },
        {
          type: 'tool-run_office_script',
          toolCallId: 'office',
          state: 'input-streaming',
          input: undefined,
          toolMetadata: { piInputHeader: true },
        },
      ],
    },
  ] satisfies { parts: ThunderboltUIMessage['parts'] }[])(
    'does not persist stream framing without assistant content (%j)',
    async ({ parts }) => {
      const mockSaveStreamingMessage = mock(() => Promise.resolve())
      const messages: ThunderboltUIMessage[] = [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hi' }],
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts,
        },
      ]
      const mockChatInstance = createMockChatInstance(messages, 'streaming')
      const mockUseChat = createMockUseChat(mockChatInstance)

      hydrateStore({
        chatInstance: mockChatInstance,
        chatThread: null,
        id: 'thread-1',
        mcpClients: [],
        models: [],
        selectedModel: null,
        triggerData: null,
      })

      render(
        <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
          Test
        </SavePartialAssistantMessagesHandler>,
        { wrapper: createQueryTestWrapper() },
      )

      await act(async () => {
        await getClock().tickAsync(600)
      })

      // Nothing to crash-recover, and persisting it outlives the in-memory drop an
      // aborted turn performs — the stopped turn would return as a failed one.
      expect(mockSaveStreamingMessage).not.toHaveBeenCalled()
    },
  )

  it('should save partial assistant message when streaming', async () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'user-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hi' }],
      },
      {
        id: 'msg-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hello, this is a partial response...' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    // The first throttled call fires immediately (no clock tick needed).
    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(1)
    expect(mockSaveStreamingMessage).toHaveBeenCalledWith({
      threadId: 'thread-1',
      message: messages[1],
      parentId: 'user-1',
    })
  })

  it('should save with correct thread id', async () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const threadId = 'custom-thread-id'
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Test message' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: threadId,
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    // No user message before it → parent is null.
    expect(mockSaveStreamingMessage).toHaveBeenCalledWith({
      threadId,
      message: messages[0],
      parentId: null,
    })
  })

  it('should save only the latest message and derive parent from the one before it', async () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
      {
        id: 'msg-2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hi there' }],
      },
      {
        id: 'msg-3',
        role: 'assistant',
        parts: [{ type: 'text', text: 'This is the latest partial message' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    expect(mockSaveStreamingMessage).toHaveBeenCalledWith({
      threadId: 'thread-1',
      message: messages[2], // only the latest message
      parentId: 'msg-2', // the message immediately before it
    })
  })

  it('should not save when messages array is empty', async () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const mockChatInstance = createMockChatInstance([], 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    await act(async () => {
      await getClock().tickAsync(600)
    })

    expect(mockSaveStreamingMessage).not.toHaveBeenCalled()
  })

  it('should throttle rapid partial updates', async () => {
    const mockSaveStreamingMessage = mock((_params: StreamingSaveParams) => Promise.resolve())
    const mockChatInstance = createMockChatInstance(
      [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'a' }] },
      ],
      'streaming',
    )
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    const { rerender } = render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    // First render → immediate save.
    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(1)

    // Rapid subsequent partials within the throttle window are coalesced.
    await act(async () => {
      mockChatInstance.messages = [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'ab' }] },
      ]
      rerender(
        <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
          Test
        </SavePartialAssistantMessagesHandler>,
      )
      mockChatInstance.messages = [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'abc' }] },
      ]
      rerender(
        <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
          Test
        </SavePartialAssistantMessagesHandler>,
      )
    })

    // Still only the immediate call — the trailing one is pending.
    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(1)

    await act(async () => {
      await getClock().tickAsync(streamingSaveThrottleMs + 100)
    })

    // Trailing call flushed once with the freshest snapshot.
    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(2)
    expect(mockSaveStreamingMessage.mock.calls[1]?.[0]).toEqual({
      threadId: 'thread-1',
      message: { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'abc' }] },
      parentId: 'user-1',
    })
  })

  it.each(['ready', 'error'] as const)('cancels stale partial saves when the stream ends with %s', async (status) => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const mockChatInstance = createMockChatInstance(
      [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'partial' }] },
      ],
      'streaming',
    )
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    const { rerender } = render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    // Immediate first save.
    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(1)

    // A later partial within the window schedules a trailing save.
    await act(async () => {
      mockChatInstance.messages = [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'partial-more' }] },
      ]
      rerender(
        <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
          Test
        </SavePartialAssistantMessagesHandler>,
      )
    })
    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(1)

    // A final delta and terminal status land together, after onFinish saved them.
    await act(async () => {
      mockChatInstance.messages = [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { id: 'msg-1', role: 'assistant', parts: [{ type: 'text', text: 'partial-final' }] },
      ]
      setStatus(mockChatInstance, status)
      rerender(
        <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
          Test
        </SavePartialAssistantMessagesHandler>,
      )
    })

    // Advance well past the throttle interval: the trailing save must NOT fire,
    // so it can't clobber onFinish's complete save with a stale snapshot.
    await act(async () => {
      await getClock().tickAsync(streamingSaveThrottleMs + 100)
    })

    expect(mockSaveStreamingMessage).toHaveBeenCalledTimes(1)
  })

  it('saves immediately at a step boundary and restarts the throttle window', async () => {
    const user: ThunderboltUIMessage = { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }
    const answer = (parts: ThunderboltUIMessage['parts']): ThunderboltUIMessage => ({
      id: 'answer-1',
      role: 'assistant',
      parts,
    })
    const chatInstance = new StreamingChat({
      messages: [user, answer([{ type: 'step-start' }, { type: 'text', text: 'a' }])],
    })
    chatInstance.transition('streaming')
    hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
    const saveStreamingMessage = mock((_params: StreamingSaveParams) => Promise.resolve())
    render(<SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />, {
      wrapper: createQueryTestWrapper(),
    })
    expect(saveStreamingMessage).toHaveBeenCalledTimes(1)

    await act(async () => {
      chatInstance.messages = [user, answer([{ type: 'step-start' }, { type: 'text', text: 'ab' }])]
      await getClock().tickAsync(10)
    })
    expect(saveStreamingMessage).toHaveBeenCalledTimes(1)

    // Move 2 s into the first window so a window that was not restarted would end before the restarted one.
    await act(async () => {
      await getClock().tickAsync(2_000)
    })

    const boundaryParts: ThunderboltUIMessage['parts'] = [
      { type: 'step-start' },
      { type: 'text', text: 'ab' },
      { type: 'step-start' },
      {
        type: 'tool-run_office_script',
        toolCallId: 'office',
        state: 'output-available',
        input: { script: 'x' },
        output: 'done',
      },
      { type: 'step-start' },
      { type: 'text', text: 'c' },
    ]
    await act(async () => {
      chatInstance.messages = [user, answer(boundaryParts)]
      await getClock().tickAsync(messageBookkeepingThrottleMs)
    })
    expect(saveStreamingMessage).toHaveBeenCalledTimes(2)
    expect(saveStreamingMessage.mock.calls[1]?.[0].message.parts).toEqual(boundaryParts)

    // The original window would end at 5 s; the restarted one ends 5 s after the boundary save.
    const latestParts = (ms: number): ThunderboltUIMessage['parts'] => [
      ...boundaryParts,
      { type: 'text', text: 'd'.repeat(ms + 1) },
    ]
    for (let ms = 0; ms < 4_800; ms += 100) {
      await act(async () => {
        chatInstance.messages = [user, answer(latestParts(ms))]
        await getClock().tickAsync(100)
      })
    }
    expect(saveStreamingMessage).toHaveBeenCalledTimes(2)

    await act(async () => {
      await getClock().tickAsync(300)
    })
    expect(saveStreamingMessage).toHaveBeenCalledTimes(3)
    expect(saveStreamingMessage.mock.calls[2]?.[0].message.parts).toEqual(latestParts(4_700))
  })

  it('treats a first framing-only step-start as a baseline, not a boundary', async () => {
    const user: ThunderboltUIMessage = { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }
    const answer = (id: string, parts: ThunderboltUIMessage['parts']): ThunderboltUIMessage => ({
      id,
      role: 'assistant',
      parts,
    })
    const previous = answer('answer-0', [{ type: 'text', text: 'x' }])
    const chatInstance = new StreamingChat({ messages: [user, previous] })
    chatInstance.transition('streaming')
    hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
    const saveStreamingMessage = mock((_params: StreamingSaveParams) => Promise.resolve())
    render(<SavePartialAssistantMessagesHandler saveStreamingMessage={saveStreamingMessage} />, {
      wrapper: createQueryTestWrapper(),
    })
    // A leading save just happened, so the throttle window is open for the new message.
    expect(saveStreamingMessage).toHaveBeenCalledTimes(1)

    const nextUser = { ...user, id: 'user-2' }
    for (const parts of [
      [{ type: 'step-start' }],
      [{ type: 'step-start' }, { type: 'text', text: 'a' }],
    ] as ThunderboltUIMessage['parts'][]) {
      await act(async () => {
        chatInstance.messages = [user, previous, nextUser, answer('answer-1', parts)]
        await getClock().tickAsync(messageBookkeepingThrottleMs)
      })
    }
    // The first step-start is only a baseline: no immediate boundary save inside the window.
    expect(saveStreamingMessage).toHaveBeenCalledTimes(1)

    await act(async () => {
      await getClock().tickAsync(streamingSaveThrottleMs)
    })
    expect(saveStreamingMessage).toHaveBeenCalledTimes(2)
  })

  it('should work with dependency injection for useChat', async () => {
    const mockSaveStreamingMessage = mock(() => Promise.resolve())
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Test' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    render(
      <SavePartialAssistantMessagesHandler saveStreamingMessage={mockSaveStreamingMessage} useChat={mockUseChat}>
        Test
      </SavePartialAssistantMessagesHandler>,
      { wrapper: createQueryTestWrapper() },
    )

    expect(mockSaveStreamingMessage).toHaveBeenCalled()
  })
})
