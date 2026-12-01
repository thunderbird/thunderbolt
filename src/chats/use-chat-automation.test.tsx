/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { builtInAgent } from '@/defaults/agents'
import {
  createMockChatInstance,
  createMockChatThread,
  createMockUseChat,
  hydrateStore,
  resetStore,
} from '@/test-utils/chat-store-mocks'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { getClock } from '@/testing-library'
import type { ThunderboltUIMessage } from '@/types'
import type { Agent } from '@/types/acp'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { useChatStore } from './chat-store'
import { useChatAutomation } from './use-chat-automation'
import { applySyncedMessages } from './synced-messages'
import { convertUIMessageToDbChatMessage } from '@/lib/utils'

describe('useChatAutomation', () => {
  beforeEach(() => {
    // Reset store state before each test
    resetStore()
  })

  afterEach(async () => {
    // Wait for any pending promises to settle before cleanup
    await act(async () => {
      // Advance timers slightly to allow effects to settle
      await getClock().tickAsync(50)
    })
    // Cleanup rendered components before resetting store to prevent errors during unmount
    cleanup()
    // Reset store state after each test
    resetStore()
  })

  it('should trigger regenerate when all conditions are met', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    // Wait for useEffect to run
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).toHaveBeenCalled()
  })

  it('does not run a prompt that arrived through sync, since the device that sent it runs the turn', async () => {
    const prompt: ThunderboltUIMessage = { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
    const mockChatInstance = createMockChatInstance([], 'ready')

    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      selectedModel: null,
      triggerData: null,
    })
    act(() => {
      applySyncedMessages('thread-1', [convertUIMessageToDbChatMessage(prompt, 'thread-1')])
    })

    renderHook(() => useChatAutomation({ useChat: createMockUseChat(mockChatInstance) }), {
      wrapper: createQueryTestWrapper(),
    })
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
  })

  // THU-791 regression: Stop drops the aborted turn's empty shell, leaving the
  // user message trailing — the exact shape this hook auto-runs. The session's
  // `stopping` flag (lifted only by the next explicit send) must suppress it,
  // or Stop restarts the very turn it cancelled.
  it('should not auto-run a stopped turn (trailing user message with the session stopping)', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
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
    act(() => {
      useChatStore.getState().updateSession('thread-1', { stopping: true })
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
  })

  it.each([{ stoppedByUser: true }, { acpCommand: 'compact' as const }])(
    'should not auto-run a stopped prompt or native command after reload (%p)',
    async (metadata) => {
      const messages: ThunderboltUIMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Write a long essay' }],
          metadata,
        },
      ]
      const mockChatInstance = createMockChatInstance(messages, 'ready')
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

      renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
        wrapper: createQueryTestWrapper(),
      })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
    },
  )

  it('should not trigger if status is not ready', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'streaming')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
  })

  it('should not trigger if there are no messages', async () => {
    const mockChatInstance = createMockChatInstance([], 'ready')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
  })

  it('should not trigger if last message is not from user', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
  })

  it('should not trigger multiple times (hasTriggeredRef prevents duplicate triggers)', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    const { rerender } = renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    // First render - should trigger
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).toHaveBeenCalledTimes(1)

    // Re-render - should not trigger again
    rerender()
    await act(async () => {
      await getClock().runAllAsync()
    })

    // Should still be called only once
    expect(mockChatInstance.regenerate).toHaveBeenCalledTimes(1)
  })

  it('should handle regenerate errors gracefully', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
    const regenerateError = mock(() => Promise.reject(new Error('Regenerate failed')))
    mockChatInstance.regenerate = regenerateError

    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    // Create local spy just for this test to verify error logging
    const consoleErrorSpy = mock(() => {})
    const originalConsoleError = console.error
    console.error = consoleErrorSpy

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    // Should have attempted to regenerate
    expect(regenerateError).toHaveBeenCalled()
    // Should have logged the error
    expect(consoleErrorSpy).toHaveBeenCalledWith('Auto regenerate error', expect.any(Error))

    // Restore console.error after test
    console.error = originalConsoleError
  })

  it('should trigger when messages array has multiple messages and last is from user', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'First response' }],
      },
      {
        id: 'msg-2',
        role: 'user',
        parts: [{ type: 'text', text: 'Second message' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).toHaveBeenCalled()
  })

  it('should not trigger when messages array has multiple messages but last is not from user', async () => {
    const messages: ThunderboltUIMessage[] = [
      {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'First message' }],
      },
      {
        id: 'msg-2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Response' }],
      },
    ]
    const mockChatInstance = createMockChatInstance(messages, 'ready')
    const mockUseChat = createMockUseChat(mockChatInstance)

    // Use the real store and hydrate it with test data
    hydrateStore({
      chatInstance: mockChatInstance,
      chatThread: null,
      id: 'thread-1',
      mcpClients: [],
      models: [],
      selectedModel: null,
      triggerData: null,
    })

    renderHook(() => useChatAutomation({ useChat: mockUseChat }), {
      wrapper: createQueryTestWrapper(),
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
  })

  describe('private chats', () => {
    const hostedAgent: Agent = {
      ...builtInAgent,
      id: 'hosted-agent',
      name: 'Assistant',
      type: 'managed-http',
      transport: 'http',
      url: '/v1/agent/chat',
    }

    /** An automation thread: private (copied from a confidential model), ending
     *  on the seeded user prompt, resolved to `agent`. */
    const setupPrivateAutomationThread = (agent: Agent) => {
      const messages: ThunderboltUIMessage[] = [{ id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }]
      const mockChatInstance = createMockChatInstance(messages, 'ready')
      hydrateStore({
        chatInstance: mockChatInstance,
        chatThread: createMockChatThread({ isEncrypted: 1, wasTriggeredByAutomation: 1 }),
        id: 'thread-1',
        mcpClients: [],
        models: [],
        selectedModel: null,
        triggerData: null,
      })
      act(() => {
        useChatStore.getState().updateSession('thread-1', { selectedAgent: agent })
      })
      return mockChatInstance
    }

    it('refuses to send a private chat to a non-built-in agent, and logs why', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      const mockChatInstance = setupPrivateAutomationThread(hostedAgent)

      renderHook(() => useChatAutomation({ useChat: createMockUseChat(mockChatInstance) }), {
        wrapper: createQueryTestWrapper(),
      })
      await act(async () => {
        await getClock().runAllAsync()
      })

      // A dependency change that leaves the block in place must not log again.
      act(() => {
        useChatStore.getState().updateSession('thread-1', { selectedAgent: { ...hostedAgent } })
      })
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockChatInstance.regenerate).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Not auto-running private chat'))
      warn.mockRestore()
    })

    it('sends once the chat is switched to the built-in agent', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      const mockChatInstance = setupPrivateAutomationThread(hostedAgent)

      renderHook(() => useChatAutomation({ useChat: createMockUseChat(mockChatInstance) }), {
        wrapper: createQueryTestWrapper(),
      })
      await act(async () => {
        await getClock().runAllAsync()
      })
      act(() => {
        useChatStore.getState().updateSession('thread-1', { selectedAgent: builtInAgent })
      })
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockChatInstance.regenerate).toHaveBeenCalledTimes(1)
      warn.mockRestore()
    })
  })
})
