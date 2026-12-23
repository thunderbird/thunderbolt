/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import {
  createMockChatInstance,
  createMockChatThread,
  createMockModel,
  createMockUseChat,
  hydrateStore,
  resetStore,
} from '@/test-utils/chat-store-mocks'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import type { Model, ThunderboltUIMessage } from '@/types'
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { createElement, createRef, type ReactNode, useReducer } from 'react'
import { BrowserRouter } from 'react-router'
import { useChatStore } from '@/chats/chat-store'
import { setPendingPrompt, usePendingPromptStore } from '@/chats/pending-prompt-store'
import { useAcpSessionStore } from '@/acp/session-state-store'
import { useAgentCommandsStore } from '@/acp/agent-commands-store'
import { sessionConfigKey } from '@/acp/session-config-store'
import { useConfigStore } from '@/api/config-store'
import { CreateItemProvider } from '@/components/create-item/context'
import { SidebarProvider } from '@/components/ui/sidebar'
import { ContentViewProvider } from '@/content-view/context'
import { ActiveContentView } from '@/content-view/active-content-view'
import { getClock } from '@/testing-library'
import { getDb } from '@/db/database'
import { orgPoliciesTable } from '@/db/tables'
import { waitForElement } from '@/test-utils/powersync-reactivity-test'
import { builtInAgent } from '@/defaults/agents'
import { defaultSkillOfficeXlsx, defaultSkillWeather } from '@/defaults/skills'
import { estimateTokensForText } from '@/ai/tokenizers'
import { officeXlsxSkill } from '@/office/skills/xlsx'
import * as skillHooks from '@/skills/use-skills'
import * as officeSkills from '@/office/skills'
import * as adapterCache from '@/acp/adapter-cache'
import * as attachmentStorage from '@/lib/file-blob-storage'
import * as platform from '@/lib/platform'
import * as tauri from '@tauri-apps/api/core'
import { revokeLocalFiles } from '@/local-files/connection'
import * as chatMessagesLoader from './chat-messages-loader'
import type { Agent } from '@/types/acp'
import type { PathFile } from '@/lib/native-files'
import { ChatPromptInput, type ChatPromptInputRef } from './chat-prompt-input'
import type { ImageSupportCheck } from './use-image-support-check'
// The fake clock cannot wait for cold module I/O; browser coverage exercises the first lazy load.
import '@/components/context-usage/compaction-summary-content'

/** The context button is named "Context usage", or "<percent> of context used" once usage shows. */
const contextUsageName = /^(Context usage|\S+ of context used)$/

// The real blob store uses IndexedDB, which isn't available in the test env.
// Back it with an in-memory Map so the attach path (put → chip render) works.
// Spies rather than a module mock, so other test files still get the real store.
const attachmentStore = new Map<string, attachmentStorage.StoredFile>()
const attachmentSpies: { mockRestore: () => void }[] = []
beforeEach(() => {
  attachmentSpies.push(
    spyOn(attachmentStorage, 'putAttachment').mockImplementation(async (file) => {
      attachmentStore.set(file.id, file)
    }),
    spyOn(attachmentStorage, 'getAttachment').mockImplementation(async (id) => attachmentStore.get(id) ?? null),
    spyOn(attachmentStorage, 'deleteAttachment').mockImplementation(async (id) => {
      attachmentStore.delete(id)
    }),
  )
})
afterEach(() => {
  attachmentSpies.splice(0).forEach((spy) => spy.mockRestore())
})

const createMockUseContextTracking =
  (
    isOverflowing: boolean = false,
    isContextKnown: boolean = true,
    usedTokens: number | null = 1000,
    maxTokens: number | null = 2000,
  ) =>
  (_options?: { model?: Model | null; chatThreadId?: string; currentInput?: string; onOverflow?: () => void }) => ({
    usedTokens,
    maxTokens,
    isContextKnown,
    isOverflowing,
    isLoading: false,
    estimateTokensForInput: (_input: string) => 0,
  })

const remoteAcpAgent: Agent = {
  ...builtInAgent,
  id: 'remote-agent',
  type: 'remote-acp',
  transport: 'websocket',
  url: 'wss://agent.example/ws',
  isSystem: 0,
  userId: 'user-1',
}

const hostedAgent: Agent = {
  ...builtInAgent,
  id: 'hosted-agent',
  type: 'managed-http',
  transport: 'http',
  url: '/v1/agent/chat',
}

/** Skips the agent warm-up, which would otherwise open a real connection to a test agent's url. */
const noWarmUp = () => {}

const createMockUseIsMobile =
  (isMobile: boolean = false) =>
  () => ({
    isMobile,
  })

const TestWrapper = ({ children }: { children: ReactNode }) => {
  const queryWrapper = createQueryTestWrapper()
  return createElement(
    BrowserRouter,
    null,
    createElement(
      SidebarProvider,
      null,
      createElement(
        ContentViewProvider,
        null,
        createElement(CreateItemProvider, null, createElement(queryWrapper, null, children)),
        createElement(ActiveContentView),
      ),
    ),
  )
}

/** Hydrate the chat store with sensible defaults for testing */
const setupStore = (
  status: 'ready' | 'submitted' | 'streaming' | 'error' = 'ready',
  messages: ThunderboltUIMessage[] = [],
) => {
  const mockModel = createMockModel()
  const mockChatInstance = createMockChatInstance(messages, status)
  const mockUseChat = createMockUseChat(mockChatInstance)

  hydrateStore({
    chatInstance: mockChatInstance,
    chatThread: createMockChatThread(),
    id: 'thread-1',
    mcpClients: [],
    models: [mockModel],
    selectedModel: mockModel,
    triggerData: null,
  })

  return { mockModel, mockChatInstance, mockUseChat }
}

/** Fill of the context-usage ring, read from its progress circle (the indicator shows no number). */
const contextRingPercent = () => {
  const ring = screen.getByRole('button', { name: contextUsageName }).querySelectorAll('circle')[1]
  const circumference = 2 * Math.PI * Number(ring.getAttribute('r'))
  return Math.round((1 - Number(ring.getAttribute('stroke-dashoffset')) / circumference) * 100)
}

describe('ChatPromptInput', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(() => {
    resetStore()
    // Drafts flush on unmount and otherwise survive into the next randomized case.
    localStorage.removeItem('draft:thread-1')
    useAcpSessionStore.setState({ sessions: new Map(), owners: new Map() })
  })

  afterEach(async () => {
    cleanup()
    localStorage.removeItem('draft:thread-1')
    resetStore()
    useAcpSessionStore.setState({ sessions: new Map(), owners: new Map() })
    await resetTestDatabase()
  })

  describe('rendering', () => {
    it('warms only the selected agent type on first input and after a type change', () => {
      const { mockUseChat } = setupStore()
      const preloadAgent = spyOn(adapterCache, 'preloadAgentConnection').mockImplementation(() => {})
      const preloadMessages = spyOn(chatMessagesLoader, 'preloadChatMessageList').mockImplementation(() => {})
      try {
        render(
          <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
          { wrapper: TestWrapper },
        )
        const textarea = screen.getByPlaceholderText('Ask me anything…')
        expect(preloadAgent).not.toHaveBeenCalled()
        expect(preloadMessages).not.toHaveBeenCalled()

        fireEvent.change(textarea, { target: { value: 'a' } })
        fireEvent.change(textarea, { target: { value: 'ab' } })
        expect(preloadAgent.mock.calls).toEqual([['built-in']])

        act(() => useChatStore.getState().updateSession('thread-1', { selectedAgent: remoteAcpAgent }))
        fireEvent.change(textarea, { target: { value: 'abc' } })
        fireEvent.change(textarea, { target: { value: 'abcd' } })
        expect(preloadAgent.mock.calls).toEqual([['built-in'], ['remote-acp']])

        act(() => useChatStore.getState().updateSession('thread-1', { selectedAgent: hostedAgent }))
        fireEvent.change(textarea, { target: { value: 'abcde' } })
        expect(preloadAgent.mock.calls).toEqual([['built-in'], ['remote-acp'], ['managed-http']])
        expect(preloadMessages).toHaveBeenCalledTimes(1)
      } finally {
        cleanup()
        preloadAgent.mockRestore()
        preloadMessages.mockRestore()
      }
    })

    it('ignores parent stream renders while keeping the draft editable', () => {
      const { mockUseChat } = setupStore()
      const onRender = mock(() => {})
      const countedUseChat: typeof mockUseChat = (options) => {
        onRender()
        return mockUseChat(options)
      }
      const useIsMobile = createMockUseIsMobile()
      const Parent = () => {
        const [, rerender] = useReducer((value: number) => value + 1, 0)
        return (
          <>
            <button onClick={rerender}>Parent update</button>
            <ChatPromptInput useChat={countedUseChat} useIsMobile={useIsMobile} />
          </>
        )
      }
      render(<Parent />, { wrapper: TestWrapper })
      const initialRenders = onRender.mock.calls.length

      for (let token = 0; token < 20; token++) {
        fireEvent.click(screen.getByRole('button', { name: 'Parent update' }))
      }

      expect(onRender.mock.calls.length - initialRenders).toBe(0)
      const input = screen.getByPlaceholderText('Ask me anything…')
      expect(input).toHaveValue('')
      fireEvent.change(input, { target: { value: 'My next question' } })
      expect(input).toHaveValue('My next question')
      expect(onRender.mock.calls.length).toBeGreaterThan(initialRenders)
    })

    it('should render textarea with placeholder', () => {
      const { mockUseChat } = setupStore()

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByPlaceholderText('Ask me anything…')).toBeInTheDocument()
    })

    it('unmounts the pinned-skills queries once the chat has messages and restores them for an empty chat', () => {
      const { mockUseChat, mockChatInstance } = setupStore()
      const previousConfig = useConfigStore.getState()
      useConfigStore.setState({ config: {}, configLoaded: true })
      const pinnedQuery = spyOn(skillHooks, 'usePinnedSkills').mockReturnValue({
        pinned: [defaultSkillWeather],
        pinnedSet: new Set([defaultSkillWeather.id]),
        togglePin: async () => undefined,
        reorderPins: async () => undefined,
      })
      try {
        render(
          <ChatPromptInput
            useChat={mockUseChat}
            useIsMobile={createMockUseIsMobile()}
            useContextTracking={createMockUseContextTracking()}
          />,
          { wrapper: TestWrapper },
        )
        expect(screen.getByLabelText('Add a skill')).toBeInTheDocument()
        expect(pinnedQuery).toHaveBeenCalled()
        pinnedQuery.mockClear()

        mockChatInstance.messages.push({ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] })
        const input = screen.getByPlaceholderText('Ask me anything…')
        for (const value of ['N', 'Ne', 'Next']) {
          fireEvent.change(input, { target: { value } })
        }
        expect(screen.queryByLabelText('Add a skill')).toBeNull()
        expect(pinnedQuery).not.toHaveBeenCalled()
        expect(input).toHaveValue('Next')
        expect(screen.getByRole('button', { name: contextUsageName })).toBeInTheDocument()

        mockChatInstance.messages.length = 0
        fireEvent.change(input, { target: { value: '' } })
        expect(screen.getByLabelText('Add a skill')).toBeInTheDocument()
        expect(pinnedQuery).toHaveBeenCalled()
      } finally {
        cleanup()
        pinnedQuery.mockRestore()
        useConfigStore.setState(previousConfig)
      }
    })
  })

  describe('stop button', () => {
    it('shows the Stop button while the model is thinking (submitted)', () => {
      const { mockUseChat } = setupStore('submitted')

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByLabelText('Stop generating')).toBeInTheDocument()
      expect(screen.queryByLabelText('Send message')).toBeNull()
    })

    it('shows the Stop button while streaming', () => {
      const { mockUseChat } = setupStore('streaming')

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByLabelText('Stop generating')).toBeInTheDocument()
    })

    it('preserves an editable draft while compaction blocks sending and allows stopping', () => {
      const { mockUseChat, mockChatInstance } = setupStore()
      useChatStore.getState().updateSession('thread-1', { compactionStatus: 'compacting' })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const input = screen.getByPlaceholderText('Ask me anything…')
      expect(screen.queryByText('Compacting…')).toBeNull()
      expect(input).toBeEnabled()
      fireEvent.change(input, { target: { value: 'My next question' } })
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
      fireEvent.submit(input.closest('form')!)
      expect(mockChatInstance.sendMessage).not.toHaveBeenCalled()
      expect(input).toHaveValue('My next question')
      expect(screen.queryByLabelText('Send message')).toBeNull()

      fireEvent.click(screen.getByLabelText('Stop generating'))
      expect(mockChatInstance.stop).toHaveBeenCalledTimes(1)
      act(() => useChatStore.getState().updateSession('thread-1', { compactionStatus: 'compacted' }))
      expect(screen.queryByText('Compacting…')).toBeNull()
      expect(screen.queryByText('Compacted')).toBeNull()
      expect(input).toHaveValue('My next question')
      expect(screen.getByLabelText('Send message')).toBeEnabled()
      act(() => useChatStore.getState().updateSession('thread-1', { compactionStatus: 'idle' }))
      expect(screen.queryByText('Compacted')).toBeNull()
    })

    // Empty assistant turn sitting with status `ready` and retryCount 0 while the
    // thread shows a recovery spinner — the Stop button must still be present.
    it('shows the Stop button during empty-turn recovery (status ready, retryCount 0)', () => {
      const messages: ThunderboltUIMessage[] = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'How are you doing?' }] },
        { id: 'a1', role: 'assistant', parts: [] },
      ]
      const { mockUseChat } = setupStore('ready', messages)

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByLabelText('Stop generating')).toBeInTheDocument()
    })

    it('shows the Stop button during an auto-retry backoff (status ready)', () => {
      const { mockUseChat } = setupStore('ready')
      act(() => {
        useChatStore.getState().updateSession('thread-1', { retryCount: 1, retriesExhausted: false })
      })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByLabelText('Stop generating')).toBeInTheDocument()
    })

    it('hides the Stop button once retries are exhausted', () => {
      const { mockUseChat } = setupStore('ready')
      act(() => {
        useChatStore.getState().updateSession('thread-1', { retryCount: 3, retriesExhausted: true })
      })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.queryByLabelText('Stop generating')).toBeNull()
    })

    it('calls stop on click', () => {
      const { mockUseChat, mockChatInstance } = setupStore('streaming')

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const stopButton = screen.getByLabelText('Stop generating') as HTMLButtonElement
      act(() => {
        fireEvent.click(stopButton)
      })

      expect(mockChatInstance.stop).toHaveBeenCalledTimes(1)
      // The mock `stop` doesn't flip the session's `stopping` flag, so the button
      // still shows its pre-stop state here; the stopping state is covered below.
      expect(stopButton.querySelector('.animate-spin')).toBeNull()
    })

    it('shows the stopping spinner and stays pressable while the turn unwinds', () => {
      const { mockUseChat, mockChatInstance } = setupStore('streaming')
      act(() => {
        useChatStore.getState().updateSession('thread-1', { stopping: true })
      })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const stopButton = screen.getByLabelText('Stopping') as HTMLButtonElement
      expect(stopButton.querySelector('.animate-spin')).not.toBeNull()
      // Stays pressable: stop is idempotent, and disabling it would leave no
      // escape hatch if the teardown stalls.
      expect(stopButton.disabled).toBe(false)
      act(() => {
        fireEvent.click(stopButton)
      })
      expect(mockChatInstance.stop).toHaveBeenCalledTimes(1)
    })
  })

  describe('ACP context controls', () => {
    it.each([undefined, ''])(
      'offers manual compaction using the session command (input hint: %p)',
      async (inputHint) => {
        const { mockUseChat, mockChatInstance } = setupStore()
        const compact = mock(async () => {})
        Object.assign(mockChatInstance, { compactContext: compact })
        useChatStore.getState().updateSession('thread-1', { selectedAgent: remoteAcpAgent })
        useAcpSessionStore
          .getState()
          .set(
            sessionConfigKey(remoteAcpAgent.id, 'thread-1'),
            { sessionId: 'acp-1', commands: [{ name: 'compact', description: 'Compact context', inputHint }] },
            {},
          )
        render(
          <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
          { wrapper: TestWrapper },
        )
        const trigger = screen.getByRole('button', { name: contextUsageName })
        expect(trigger.textContent).toBe('')
        fireEvent.click(trigger)
        expect(screen.queryByLabelText('Compaction instructions (optional)') !== null).toBe(inputHint !== undefined)
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Compact now' })))
        expect(compact).toHaveBeenCalledWith(undefined)
        expect(mockChatInstance.sendMessage).not.toHaveBeenCalled()
      },
    )

    it('does not borrow another thread’s command or the built-in model’s usage', () => {
      const { mockUseChat, mockChatInstance } = setupStore()
      Object.assign(mockChatInstance, { compactContext: mock(async () => {}) })
      useChatStore.getState().updateSession('thread-1', { selectedAgent: remoteAcpAgent })
      useAcpSessionStore
        .getState()
        .set(
          sessionConfigKey(remoteAcpAgent.id, 'another-thread'),
          { sessionId: 'acp-other', commands: [{ name: 'compact', description: 'Compact context' }] },
          {},
        )
      render(
        <ChatPromptInput
          useChat={mockUseChat}
          useContextTracking={createMockUseContextTracking(false, true, 1000, 2000)}
          useIsMobile={createMockUseIsMobile()}
          useWarmAcpCommands={noWarmUp}
        />,
        { wrapper: TestWrapper },
      )
      expect(screen.queryByRole('button', { name: contextUsageName })).toBeNull()
    })

    it('uses matching persisted usage until live session usage arrives and clears it for a replacement session', () => {
      const messages: ThunderboltUIMessage[] = [
        {
          id: 'reply',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Done' }],
          metadata: { acpContextUsage: { agentId: remoteAcpAgent.id, sessionId: 'acp-1', used: 100, size: 1000 } },
        },
      ]
      const { mockUseChat } = setupStore('ready', messages)
      useChatStore.getState().updateSession('thread-1', {
        selectedAgent: remoteAcpAgent,
        chatThread: createMockChatThread({ agentId: remoteAcpAgent.id, acpSessionId: 'acp-1' }),
      })
      const { rerender } = render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )
      expect(contextRingPercent()).toBe(10)
      const key = sessionConfigKey(remoteAcpAgent.id, 'thread-1')
      act(() =>
        useAcpSessionStore.getState().set(
          key,
          {
            sessionId: 'acp-1',
            commands: [],
            usage: { agentId: remoteAcpAgent.id, sessionId: 'acp-1', used: 600, size: 2000 },
          },
          {},
        ),
      )
      expect(contextRingPercent()).toBe(30)
      act(() => useAcpSessionStore.getState().set(key, { sessionId: 'acp-2', commands: [] }, {}))
      expect(screen.queryByRole('button', { name: contextUsageName })).toBeNull()
      act(() => useAcpSessionStore.setState({ sessions: new Map(), owners: new Map() }))
      messages[0].metadata!.acpContextUsage!.agentId = 'another-agent'
      rerender(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
      )
      expect(screen.queryByRole('button', { name: contextUsageName })).toBeNull()
    })

    it('leaves token limits to the external agent rather than blocking a normal send', async () => {
      const { mockUseChat, mockChatInstance } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedAgent: remoteAcpAgent })
      const { container } = render(
        <ChatPromptInput
          useChat={mockUseChat}
          useContextTracking={createMockUseContextTracking(true)}
          useIsMobile={createMockUseIsMobile()}
          useWarmAcpCommands={noWarmUp}
        />,
        { wrapper: TestWrapper },
      )
      fireEvent.change(screen.getByPlaceholderText('Ask me anything…'), { target: { value: 'Continue' } })
      await act(async () => fireEvent.submit(container.querySelector('form')!))
      expect(mockChatInstance.sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  describe('saved compaction summary', () => {
    it('opens from the saved context menu without sending or compacting', async () => {
      const messages: ThunderboltUIMessage[] = [
        {
          id: 'saved',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Original reply' }],
          metadata: {
            contextCompaction: {
              version: 1,
              summary: '## Saved decisions\n\nPreserve the keyboard shortcuts.',
              tokensBefore: 8_000,
              contextTokens: 2_000,
              retainedTail: [],
            },
          },
        },
      ]
      const { mockUseChat, mockChatInstance } = setupStore('ready', messages)
      // Reading a stored summary remains available even after switching agents.
      useChatStore
        .getState()
        .updateSession('thread-1', { selectedAgent: remoteAcpAgent, compactionStatus: 'compacted' })
      render(
        <ChatPromptInput
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useContextTracking={createMockUseContextTracking(false, false, null, null)}
          useWarmAcpCommands={noWarmUp}
        />,
        { wrapper: TestWrapper },
      )

      const contextTrigger = screen.getByRole('button', { name: contextUsageName })
      fireEvent.click(contextTrigger)
      await act(async () => {
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'View summary' }))
      })
      expect(screen.getByRole('region', { name: 'Compaction summary' })).toBeInTheDocument()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('heading', { name: 'Saved decisions' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      await act(async () => {
        await getClock().tickAsync(1)
      })
      expect(contextTrigger).toHaveFocus()
      expect(contextTrigger).toHaveAttribute('aria-expanded', 'false')

      expect(screen.queryByRole('button', { name: 'View summary' })).toBeNull()
      expect(screen.queryByRole('region', { name: 'Compaction summary' })).toBeNull()
      expect(mockChatInstance.sendMessage).not.toHaveBeenCalled()
      expect(messages[0].parts).toEqual([{ type: 'text', text: 'Original reply' }])
    })
  })

  describe('mobile layout', () => {
    it('should apply mobile class names', () => {
      const { mockUseChat } = setupStore()

      const { container } = render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile(true)} />,
        { wrapper: TestWrapper },
      )

      const form = container.querySelector('form')
      expect(form?.className).toContain('gap-0')
      expect(form?.className).toContain('p-2')
    })

    it('should apply unified class names when not mobile', () => {
      const { mockUseChat } = setupStore()

      const { container } = render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile(false)} />,
        { wrapper: TestWrapper },
      )

      const form = container.querySelector('form')
      expect(form?.className).toContain('gap-0')
      expect(form?.className).toContain('p-2')
    })

    it('keeps context controls available on mobile', () => {
      const { mockUseChat } = setupStore()

      render(
        <ChatPromptInput
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile(true)}
          useContextTracking={createMockUseContextTracking(false, true, 1000, 2000)}
        />,
        { wrapper: TestWrapper },
      )

      expect(screen.getByRole('button', { name: contextUsageName })).toBeInTheDocument()
    })

    it('should show context usage indicator on desktop', () => {
      const { mockUseChat } = setupStore()

      render(
        <ChatPromptInput
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile(false)}
          useContextTracking={createMockUseContextTracking(false, true, 1000, 2000)}
        />,
        { wrapper: TestWrapper },
      )

      expect(contextRingPercent()).toBe(50)
    })
  })

  describe('ref methods', () => {
    it('should expose focus method that focuses textarea', () => {
      const { mockUseChat } = setupStore()
      const ref = createRef<ChatPromptInputRef>()

      render(<ChatPromptInput ref={ref} useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      const focusSpy = mock(() => {})
      const setSelectionRangeSpy = mock(() => {})
      textarea.focus = focusSpy
      textarea.setSelectionRange = setSelectionRangeSpy

      act(() => {
        ref.current?.focus()
      })

      expect(focusSpy).toHaveBeenCalled()
      expect(setSelectionRangeSpy).toHaveBeenCalled()
    })

    it('should expose setInput method that updates textarea value', () => {
      const { mockUseChat } = setupStore()
      const ref = createRef<ChatPromptInputRef>()

      render(<ChatPromptInput ref={ref} useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      act(() => {
        ref.current?.setInput('Test input')
      })

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      expect(textarea.value).toBe('Test input')
    })
  })

  describe('submitOnEnter', () => {
    it('keeps overflow protection and hides compaction for an Anthropic model outside Pi’s catalog', async () => {
      const { mockUseChat, mockChatInstance } = setupStore()
      Object.assign(mockChatInstance, { compactContext: mock(async () => {}) })
      useChatStore.getState().updateSession('thread-1', {
        selectedModel: createMockModel({ provider: 'anthropic', model: 'unlisted-model', toolUsage: 1 }),
      })
      const trackEvent = mock(() => {})
      const { container } = render(
        <ChatPromptInput
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useContextTracking={createMockUseContextTracking(true)}
          trackEvent={trackEvent}
        />,
        { wrapper: TestWrapper },
      )
      fireEvent.change(screen.getByPlaceholderText('Ask me anything…'), { target: { value: 'too long' } })
      await act(async () => fireEvent.submit(container.querySelector('form')!))
      expect(trackEvent).toHaveBeenCalledWith(
        'chat_send_prompt_overflow',
        expect.objectContaining({ model_name: 'unlisted-model' }),
      )
      expect(mockChatInstance.sendMessage).not.toHaveBeenCalled()
    })

    it('should disable submit on enter when mobile viewport', () => {
      const { mockUseChat } = setupStore()

      const { container } = render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile(true)} />,
        { wrapper: TestWrapper },
      )

      const textarea = container.querySelector('textarea')!
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      const preventDefaultSpy = mock(() => {})
      Object.defineProperty(enterEvent, 'preventDefault', { value: preventDefaultSpy })

      textarea.dispatchEvent(enterEvent)

      // On mobile, Enter should NOT be prevented (it creates a newline naturally)
      expect(preventDefaultSpy).not.toHaveBeenCalled()
    })

    it('tracks overflow with scalar model properties only', async () => {
      const { mockUseChat } = setupStore()
      const trackEvent = mock(() => {})
      const { container } = render(
        <ChatPromptInput
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useContextTracking={createMockUseContextTracking(true)}
          trackEvent={trackEvent}
        />,
        { wrapper: TestWrapper },
      )
      const textarea = screen.getByPlaceholderText('Ask me anything…')

      fireEvent.change(textarea, { target: { value: 'too long' } })
      await act(async () => {
        fireEvent.submit(container.querySelector('form')!)
      })

      expect(trackEvent).toHaveBeenCalledWith('chat_send_prompt_overflow', {
        model_id: 'model-1',
        model_name: 'gpt-4',
        provider: 'openai',
        length: 8,
        prompt_number: 1,
      })
    })
  })

  describe('backspace atomic chip deletion', () => {
    const chipSkill = {
      id: 'skill-1',
      name: 'daily-brief',
      label: 'Daily Brief',
      description: '',
      instruction: 'You are a daily brief assistant.',
      enabled: 1,
      pinnedOrder: null,
      deletedAt: null,
      defaultHash: null,
      userId: null,
    }

    // Typed against the real hooks (no casts) so a signature change here is a
    // compile error, not a silently-drifting fake.
    const fakeUseLibrarySkills: typeof import('@/skills/use-skills').useLibrarySkills = () => ({
      skills: [chipSkill],
      isLoading: false,
      isFetching: false,
      createSkill: async () => chipSkill,
      updateSkill: async () => undefined,
      softDeleteSkill: async () => undefined,
    })

    const fakeUseEnabledSkills: typeof import('@/skills/use-skills').useEnabledSkills = () => ({
      isEnabled: () => true,
      setEnabled: async () => undefined,
    })

    // 'run /Daily Brief now' — the display token spans [4, 16).
    const tokenText = 'run /Daily Brief now'

    /** Render with the chip skill in the library, seed the input, place the caret. */
    const setupWithToken = (caret: number, text = tokenText) => {
      const { mockUseChat } = setupStore()
      const ref = createRef<ChatPromptInputRef>()
      render(
        <ChatPromptInput
          ref={ref}
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useLibrarySkills={fakeUseLibrarySkills}
          useEnabledSkills={fakeUseEnabledSkills}
        />,
        { wrapper: TestWrapper },
      )
      act(() => {
        ref.current?.setInput(text)
      })
      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      textarea.setSelectionRange(caret, caret)
      return textarea
    }

    const pressBackspace = (textarea: HTMLTextAreaElement, modifiers: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true, ...modifiers })
      act(() => {
        textarea.dispatchEvent(event)
      })
      return event
    }

    it('deletes the whole display token on Backspace with a collapsed caret right after it', () => {
      const textarea = setupWithToken(16)
      const event = pressBackspace(textarea)

      expect(event.defaultPrevented).toBe(true)
      expect(textarea.value).toBe('run  now')
    })

    it('deletes the whole badge and separator from the insertion caret position', () => {
      const textarea = setupWithToken(17)
      const event = pressBackspace(textarea)

      expect(event.defaultPrevented).toBe(true)
      expect(textarea.value).toBe('run now')
    })

    it('does not delete atomically when Backspace carries a modifier', () => {
      for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
        cleanup()
        resetStore()
        const textarea = setupWithToken(16)
        const event = pressBackspace(textarea, modifiers)

        // The default (word/line) deletion proceeds — our handler stays out.
        expect(event.defaultPrevented).toBe(false)
        expect(textarea.value).toBe(tokenText)
      }
    })

    it('leaves plain Backspace mid-word alone (no token touched)', () => {
      // Caret inside the trailing "now", clear of the token span.
      const textarea = setupWithToken(19)
      const event = pressBackspace(textarea)

      expect(event.defaultPrevented).toBe(false)
      expect(textarea.value).toBe(tokenText)
    })

    describe.each([
      [false, true],
      [true, false],
    ])('slash commands, minimalMode: %s', (minimalMode, active) => {
      beforeEach(() => {
        useConfigStore.setState({ config: { minimalMode } })
      })

      it('opens the slash popup on `/` only when active', () => {
        const textarea = setupWithToken(1, '/')
        fireEvent.select(textarea)
        expect(screen.queryByRole('listbox') !== null).toBe(active)
      })

      it('highlights a committed token only when active', () => {
        setupWithToken(16)
        expect(document.querySelector('.skill-token') !== null).toBe(active)
      })

      it('sends the token verbatim in minimal mode and normalized to the slug otherwise', async () => {
        setupWithToken(16)
        await act(async () => {
          fireEvent.submit(document.querySelector('form')!)
        })
        const sent = useChatStore.getState().sessions.get('thread-1')!.chatInstance.sendMessage as ReturnType<
          typeof mock
        >
        expect(sent.mock.calls[0][0].parts[0].text).toBe(active ? 'run /daily-brief now' : tokenText)
      })

      it('lets Backspace delete one character of a token only in minimal mode', () => {
        const textarea = setupWithToken(16)
        const event = pressBackspace(textarea)
        expect(event.defaultPrevented).toBe(active)
      })
    })
  })

  describe('organization skills', () => {
    const orgSkill = {
      id: 'org-skill-1',
      name: 'release-notes',
      label: 'Release notes',
      description: 'Drafts release notes.',
      instruction: 'Group the changes by area.',
      enabled: 1,
      pinnedOrder: null,
      deletedAt: null,
      defaultHash: null,
      userId: null,
    }
    const fakeUseOrgSkills: typeof import('@/skills/use-skills').useOrgSkills = () => ({
      orgSkills: [orgSkill],
      orgSkillIds: new Set([orgSkill.id]),
      isLoading: false,
    })

    const personalSkill = { ...orgSkill, id: 'mine-1', name: 'release-plan', label: 'Release plan' }
    const libraryOf =
      (skills: (typeof orgSkill)[]): typeof import('@/skills/use-skills').useLibrarySkills =>
      () => ({
        skills,
        isLoading: false,
        isFetching: false,
        createSkill: async () => personalSkill,
        updateSkill: async () => undefined,
        softDeleteSkill: async () => undefined,
      })

    const renderWith = (
      session: Parameters<ReturnType<typeof useChatStore.getState>['updateSession']>[1],
      text: string,
      personal = [personalSkill],
    ) => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', session)
      const ref = createRef<ChatPromptInputRef>()
      render(
        <ChatPromptInput
          ref={ref}
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useLibrarySkills={libraryOf(personal)}
          useOrgSkills={fakeUseOrgSkills}
          useWarmAcpCommands={noWarmUp}
        />,
        { wrapper: TestWrapper },
      )
      act(() => {
        ref.current?.setInput(text)
      })
      const textarea = screen.getByRole('textbox')
      if (!(textarea instanceof HTMLTextAreaElement)) {
        throw new Error('Expected the composer textarea')
      }
      textarea.setSelectionRange(text.length, text.length)
      fireEvent.select(textarea)
    }

    it('offers one, badged, to the built-in agent only', () => {
      renderWith({}, '/rel')
      const option = screen.getByRole('option', { name: /Release notes/ })
      expect(within(option).getByText('Organization')).toBeInTheDocument()
      expect(within(screen.getByRole('option', { name: /Release plan/ })).queryByText('Organization')).toBeNull()
      cleanup()
      resetStore()

      // The member's own match keeps the menu open, so the org row's absence is the agent's doing.
      renderWith({ selectedAgent: remoteAcpAgent }, '/rel')
      expect(screen.getByRole('option', { name: /Release plan/ })).toBeInTheDocument()
      expect(screen.queryByRole('option', { name: /Release notes/ })).toBeNull()
    })

    // The member's enabled map has no org id, which reads as enabled: never a disabled token that links to an edit.
    it('highlights its token as enabled', () => {
      renderWith({}, '/Release notes now')
      expect(document.querySelector('.skill-token')).toHaveClass('text-muted-foreground')
    })

    it("keeps the member's own skill when an org skill has its name", async () => {
      renderWith({}, '/Release notes now', [{ ...personalSkill, name: 'my-notes', label: 'Release notes' }])
      expect(screen.queryByRole('listbox')).toBeNull()
      await act(async () => {
        fireEvent.submit(document.querySelector('form')!)
      })
      const sent = useChatStore.getState().sessions.get('thread-1')!.chatInstance.sendMessage as ReturnType<typeof mock>
      expect(sent.mock.calls[0][0].parts[0].text).toBe('/my-notes now')
    })
  })

  describe('org agent category', () => {
    const memberSkill = {
      id: 'skill-1',
      name: 'daily-brief',
      label: 'Daily Brief',
      description: 'Morning summary',
      instruction: 'You are a daily brief assistant.',
      enabled: 1,
      pinnedOrder: null,
      deletedAt: null,
      defaultHash: null,
      userId: null,
    }
    const fakeUseLibrarySkills: typeof import('@/skills/use-skills').useLibrarySkills = () => ({
      skills: [memberSkill],
      isLoading: false,
      isFetching: false,
      createSkill: async () => memberSkill,
      updateSkill: async () => undefined,
      softDeleteSkill: async () => undefined,
    })
    const fakeUseEnabledSkills: typeof import('@/skills/use-skills').useEnabledSkills = () => ({
      isEnabled: () => true,
      setEnabled: async () => undefined,
    })

    afterEach(() => {
      useAgentCommandsStore.setState({ byAgentId: {} })
      window.history.replaceState(null, '')
    })

    it.each([
      ['sealed', false],
      ['extensible', true],
    ] as const)("with a %s org agent, offers the member's skills: %p", async (category, offered) => {
      const { mockUseChat } = setupStore()
      const orgAgent: Agent = { ...remoteAcpAgent, id: 'org-agent', isSystem: 1, userId: null, orgCategory: category }
      useChatStore.getState().updateSession('thread-1', { selectedAgent: orgAgent })
      useAgentCommandsStore.getState().setCommands('org-agent', [{ name: 'deploy', description: 'Ship it' }])
      useConfigStore.setState({ config: {}, configLoaded: true })
      window.history.replaceState({ usr: { runSkill: 'daily-brief' }, key: 'run', idx: 0 }, '')
      const pinnedQuery = spyOn(skillHooks, 'usePinnedSkills').mockReturnValue({
        pinned: [memberSkill],
        pinnedSet: new Set([memberSkill.id]),
        togglePin: async () => undefined,
        reorderPins: async () => undefined,
      })
      try {
        const ref = createRef<ChatPromptInputRef>()
        render(
          <ChatPromptInput
            ref={ref}
            useChat={mockUseChat}
            useIsMobile={createMockUseIsMobile()}
            useLibrarySkills={fakeUseLibrarySkills}
            useEnabledSkills={fakeUseEnabledSkills}
            useWarmAcpCommands={noWarmUp}
          />,
          { wrapper: TestWrapper },
        )
        await act(async () => {})
        const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
        // The starter chip a `runSkill` link adds lands only where the skills are offered.
        expect(textarea.value.includes('Daily Brief')).toBe(offered)
        // The request is consumed either way, so a later agent switch doesn't insert it.
        expect((window.history.state as { usr?: { runSkill?: string } } | null)?.usr?.runSkill).toBeUndefined()
        expect(screen.queryByLabelText('Add a skill') !== null).toBe(offered)

        act(() => ref.current?.setInput('/'))
        textarea.setSelectionRange(1, 1)
        fireEvent.select(textarea)
        const menu = screen.getByRole('listbox')
        expect(within(menu).queryByText('/deploy')).not.toBeNull()
        expect(within(menu).queryByText('Morning summary') !== null).toBe(offered)

        act(() => ref.current?.setInput('run /daily-brief now'))
        expect(document.querySelector('.skill-token') !== null).toBe(offered)
      } finally {
        cleanup()
        pinnedQuery.mockRestore()
      }
    })
  })

  describe('Office skills in the slash menu', () => {
    const fakeUseLibrarySkills: typeof import('@/skills/use-skills').useLibrarySkills = () => ({
      skills: [defaultSkillOfficeXlsx],
      isLoading: false,
      isFetching: false,
      createSkill: async () => defaultSkillOfficeXlsx,
      updateSkill: async () => undefined,
      softDeleteSkill: async () => undefined,
    })
    const fakeUseEnabledSkills: typeof import('@/skills/use-skills').useEnabledSkills = () => ({
      isEnabled: () => true,
      setEnabled: async () => undefined,
    })

    it.each([
      ['the built-in agent with a model that uses tools', {}, true],
      ['a model without tools', { selectedModel: createMockModel({ toolUsage: 0 }) }, false],
      ['an external agent', { selectedAgent: remoteAcpAgent }, false],
    ] as const)('offers them for %s: %p', (_, session, offered) => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', session)
      const ref = createRef<ChatPromptInputRef>()
      render(
        <ChatPromptInput
          ref={ref}
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useLibrarySkills={fakeUseLibrarySkills}
          useEnabledSkills={fakeUseEnabledSkills}
        />,
        { wrapper: TestWrapper },
      )
      act(() => {
        ref.current?.setInput('/')
      })
      const textarea = screen.getByRole('textbox')
      if (!(textarea instanceof HTMLTextAreaElement)) {
        throw new Error('Expected the composer textarea')
      }
      textarea.setSelectionRange(1, 1)
      fireEvent.select(textarea)

      expect(screen.queryByText('Excel workbooks') !== null).toBe(offered)
    })

    it('counts the manual this build serves, not the row stub, toward the context estimate', () => {
      const { mockUseChat } = setupStore()
      const extraTokens: number[] = []
      const useContextTracking: typeof import('@/hooks/use-context-tracking').useContextTracking = (options) => {
        extraTokens.push(options.additionalInputTokens ?? 0)
        return createMockUseContextTracking()()
      }
      const ref = createRef<ChatPromptInputRef>()
      render(
        <ChatPromptInput
          ref={ref}
          useChat={mockUseChat}
          useIsMobile={createMockUseIsMobile()}
          useLibrarySkills={fakeUseLibrarySkills}
          useEnabledSkills={fakeUseEnabledSkills}
          useContextTracking={useContextTracking}
        />,
        { wrapper: TestWrapper },
      )
      act(() => {
        ref.current?.setInput('/office-xlsx make a budget')
      })

      expect(extraTokens.at(-1)).toBe(estimateTokensForText(officeXlsxSkill))
    })

    it.each([
      ['an external agent', { selectedAgent: remoteAcpAgent }, false],
      ['the built-in agent with a model that uses tools', {}, true],
    ] as const)(
      'lets a pinned Office chip add itself to the chat only where the menu offers it: %s',
      async (_, session, offered) => {
        const { mockUseChat } = setupStore()
        useChatStore.getState().updateSession('thread-1', session)
        const previousConfig = useConfigStore.getState()
        useConfigStore.setState({ config: {}, configLoaded: true })
        const pinnedQuery = spyOn(skillHooks, 'usePinnedSkills').mockReturnValue({
          pinned: [defaultSkillOfficeXlsx],
          pinnedSet: new Set([defaultSkillOfficeXlsx.id]),
          togglePin: async () => undefined,
          reorderPins: async () => undefined,
        })
        try {
          render(
            <ChatPromptInput
              useChat={mockUseChat}
              useIsMobile={createMockUseIsMobile()}
              useLibrarySkills={fakeUseLibrarySkills}
              useEnabledSkills={fakeUseEnabledSkills}
              useWarmAcpCommands={noWarmUp}
            />,
            { wrapper: TestWrapper },
          )
          fireEvent.contextMenu(screen.getByText('Excel workbooks'))
          await waitForElement(() => screen.queryByText('Unpin'))

          expect(screen.queryByText('Add to chat') !== null).toBe(offered)
          expect(screen.queryByText('Add instructions to chat') !== null).toBe(offered)
        } finally {
          cleanup()
          pinnedQuery.mockRestore()
          useConfigStore.setState(previousConfig)
        }
      },
    )

    describe("adding a pinned chip's instructions while its manual loads", () => {
      let previousConfig: ReturnType<typeof useConfigStore.getState>

      beforeEach(() => {
        previousConfig = useConfigStore.getState()
        useConfigStore.setState({ config: {}, configLoaded: true })
        spyOn(skillHooks, 'usePinnedSkills').mockReturnValue({
          pinned: [defaultSkillOfficeXlsx],
          pinnedSet: new Set([defaultSkillOfficeXlsx.id]),
          togglePin: async () => undefined,
          reorderPins: async () => undefined,
        })
      })

      afterEach(() => {
        cleanup()
        mock.restore()
        useConfigStore.setState(previousConfig)
      })

      /** Renders an empty chat whose pinned Excel chip the built-in agent offers, and returns its composer. */
      const renderComposer = () => {
        const { mockUseChat } = setupStore()
        render(
          <ChatPromptInput
            useChat={mockUseChat}
            useIsMobile={createMockUseIsMobile()}
            useLibrarySkills={fakeUseLibrarySkills}
            useEnabledSkills={fakeUseEnabledSkills}
            useWarmAcpCommands={noWarmUp}
          />,
          { wrapper: TestWrapper },
        )
        const textarea = screen.getByRole('textbox')
        if (!(textarea instanceof HTMLTextAreaElement)) {
          throw new Error('Expected the composer textarea')
        }
        return textarea
      }

      const addInstructions = async () => {
        fireEvent.contextMenu(screen.getByText('Excel workbooks'))
        const add = await waitForElement(() => screen.queryByText('Add instructions to chat'))
        await act(async () => fireEvent.click(add))
      }

      it('inserts the manual at the caret the user left, keeping what they typed during the load', async () => {
        // Held so the load is cold whatever another test already loaded: the loader keeps a manual once it has it.
        const manual = Promise.withResolvers<string>()
        const load = spyOn(officeSkills, 'loadOfficeSkillBody').mockReturnValue(manual.promise)
        const textarea = renderComposer()

        await addInstructions()
        expect(load).toHaveBeenCalledWith('xlsx')
        fireEvent.change(textarea, { target: { value: 'hello world' } })
        textarea.setSelectionRange(5, 5)
        fireEvent.select(textarea)
        await act(async () => manual.resolve('MANUAL'))

        expect(textarea.value).toBe('hello MANUAL world')
      })

      it('says the load failed once and leaves the draft alone', async () => {
        const consoleError = spyOn(console, 'error').mockImplementation(() => {})
        spyOn(officeSkills, 'loadOfficeSkillBody').mockImplementation(async () => {
          throw new TypeError('Load failed')
        })
        const textarea = renderComposer()
        fireEvent.change(textarea, { target: { value: 'keep me' } })

        await addInstructions()

        expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
          'Something went wrong. Please try again.',
        ])
        expect(textarea.value).toBe('keep me')
        expect(consoleError).toHaveBeenCalled()
      })
    })
  })

  describe('agent availability', () => {
    it('renders a read-only fallback when the agent is unavailable on this platform', () => {
      const { mockUseChat } = setupStore()

      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} isAgentAvailable={() => false} />,
        { wrapper: TestWrapper },
      )

      expect(screen.queryByPlaceholderText('Ask me anything…')).toBeNull()
      expect(screen.getByRole('status').textContent ?? '').toMatch(/not available on this platform/)
    })
  })

  describe('confidential and standard models in any chat', () => {
    /** Built-in agent on a thread whose session holds `selectedModel`. */
    const renderWithModel = (selectedModel: Model) => {
      const { mockUseChat, mockChatInstance } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedModel })
      const { container } = render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })
      fireEvent.change(screen.getByPlaceholderText('Ask me anything…'), { target: { value: 'hello' } })
      const submit = async () => {
        await act(async () => {
          fireEvent.submit(container.querySelector('form')!)
        })
      }
      return { sendMessage: mockChatInstance.sendMessage, submit }
    }

    it('sends with a confidential model', async () => {
      const { sendMessage, submit } = renderWithModel(createMockModel({ isConfidential: 1 }))

      expect(screen.queryByRole('alert')).toBeNull()
      await submit()
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('keeps the selected model when another is added', async () => {
      const confidentialModel = createMockModel({ isConfidential: 1 })
      renderWithModel(confidentialModel)
      expect(screen.queryByRole('alert')).toBeNull()

      const added = createMockModel({ id: 'added', provider: 'thunderbolt', isConfidential: 0 })
      act(() => {
        useChatStore.getState().setModels([confidentialModel, added])
      })

      expect(screen.queryByRole('alert')).toBeNull()
      expect(useChatStore.getState().sessions.get('thread-1')?.selectedModel.id).toBe(confidentialModel.id)
    })

    it('sends with a standard model', async () => {
      const { sendMessage, submit } = renderWithModel(createMockModel({ isConfidential: 0 }))

      expect(screen.queryByRole('alert')).toBeNull()
      await submit()
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  describe('legacy encrypted chat on a non-built-in agent', () => {
    const notice = "This private chat won't run on Assistant. Switch to Thunderbolt to run it."

    /** An automation thread (`isEncrypted` 1 unless overridden) ending on its unanswered prompt, on the hosted agent. */
    const renderAutomationThread = ({ isEncrypted = 1 }: { isEncrypted?: 0 | 1 } = {}) => {
      const { mockUseChat, mockChatInstance } = setupStore('ready', [
        { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Daily brief' }] },
      ])
      act(() => {
        useChatStore.getState().updateSession('thread-1', {
          chatThread: createMockChatThread({ isEncrypted }),
          selectedAgent: { ...hostedAgent, name: 'Assistant' },
        })
      })
      const { container } = render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )
      return { container, sendMessage: mockChatInstance.sendMessage }
    }

    beforeEach(() => {
      useConfigStore.setState({ config: {}, configLoaded: true })
    })

    afterEach(() => {
      useConfigStore.setState({ config: {}, configLoaded: false })
    })

    it('shows no notice and allows typed and voice sends', async () => {
      const { container, sendMessage } = renderAutomationThread()

      expect(screen.queryByText(notice)).toBeNull()
      expect(screen.getByRole('button', { name: 'Start voice mode' })).toBeEnabled()

      fireEvent.change(screen.getByPlaceholderText('Ask me anything…'), { target: { value: 'Go on' } })
      await act(async () => {
        fireEvent.submit(container.querySelector('form')!)
      })
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('stays quiet on the built-in agent', () => {
      renderAutomationThread()

      act(() => {
        useChatStore.getState().updateSession('thread-1', { selectedAgent: builtInAgent })
      })

      expect(screen.queryByText(notice)).toBeNull()
    })

    it('stays quiet where the deployment has no built-in agent', () => {
      useConfigStore.setState({ config: { builtInAgentEnabled: false } })
      renderAutomationThread()

      expect(screen.queryByText("This private chat won't run on Assistant.")).toBeNull()
    })

    it('stays quiet for an unencrypted chat', () => {
      renderAutomationThread({ isEncrypted: 0 })

      expect(screen.queryByText(notice)).toBeNull()
    })
  })

  describe('connection status', () => {
    it('shows connecting indicator when the session is mid-connect', () => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', { connectionStatus: 'connecting', connectionError: null })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByRole('status').textContent ?? '').toMatch(/Connecting to /)
    })

    it('shows error indicator when the connection failed', () => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', {
        connectionStatus: 'error',
        connectionError: new Error('boom'),
      })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const alert = screen.getByRole('alert')
      expect(alert.textContent ?? '').toMatch(/Failed to connect to /)
      expect(alert.querySelector('span[title]')?.getAttribute('title')).toBe('boom')
    })

    it('extracts JSON-RPC error message into the connection-error tooltip', () => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', {
        connectionStatus: 'error',
        connectionError: new Error(JSON.stringify({ data: { message: 'agent offline' } })),
      })

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.getByRole('alert').querySelector('span[title]')?.getAttribute('title')).toBe('agent offline')
    })

    it('falls back to default selector when connectionStatus is idle', () => {
      const { mockUseChat } = setupStore()

      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(screen.queryByRole('status')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('attach control', () => {
    const openAddMenu = () =>
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Add to chat' }), { button: 0, ctrlKey: false })

    it.each([
      ['the built-in agent', builtInAgent],
      ['an ACP agent', remoteAcpAgent],
    ])('offers Upload file for %s', async (_label, agent) => {
      // A real connection to the test agent's url fails asynchronously and poisons later tests.
      const openSocket = spyOn(globalThis, 'WebSocket')
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedAgent: agent })
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )

      openAddMenu()

      expect(screen.getByRole('menuitem', { name: 'Upload file' })).toBeInTheDocument()
      await act(async () => {
        await getClock().runAllAsync()
      })
      expect(openSocket).not.toHaveBeenCalled()
      openSocket.mockRestore()
    })

    it('selects a folder from the actual composer and shows a revocable chat-scoped chip', async () => {
      const { mockUseChat } = setupStore()
      const mac = spyOn(platform, 'isMacDesktop').mockReturnValue(true)
      const invoke = spyOn(tauri, 'invoke').mockImplementation(
        async (command) =>
          (command === 'local_files_grant' ? { generation: 4, root: '/Users/test/project' } : undefined) as never,
      )
      try {
        useChatStore
          .getState()
          .updateSession('thread-1', { selectedAgent: builtInAgent, selectedModel: createMockModel({ toolUsage: 1 }) })
        render(
          <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
          { wrapper: TestWrapper },
        )
        openAddMenu()
        await act(async () => {
          fireEvent.click(screen.getByRole('menuitem', { name: 'Share local folder' }))
        })
        expect(invoke).toHaveBeenCalledWith('local_files_grant', expect.objectContaining({ chatThreadId: 'thread-1' }))
        const chip = screen.getByRole('button', { name: 'Shared folder: project' })
        expect(chip).toBeVisible()
        expect(chip).toHaveTextContent('project')
        fireEvent.click(chip)
        const details = screen.getByRole('dialog', { name: 'Shared folder' })
        expect(details).toHaveTextContent('/Users/test/project')
        invoke.mockImplementation(async (command) => (command === 'local_files_grant' ? null : undefined) as never)
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Change folder' }))
        })
        expect(invoke).toHaveBeenLastCalledWith(
          'local_files_grant',
          expect.objectContaining({ chatThreadId: 'thread-1' }),
        )
        expect(screen.getByRole('button', { name: 'Shared folder: project' })).toBeVisible()
        fireEvent.click(screen.getByRole('button', { name: 'Shared folder: project' }))
        invoke.mockImplementation(
          async (command) =>
            (command === 'local_files_grant' ? { generation: 5, root: '/Users/test/new-project' } : undefined) as never,
        )
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Change folder' }))
        })
        expect(screen.queryByRole('button', { name: 'Shared folder: project' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Shared folder: new-project' })).toBeVisible()
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Revoke shared folder access' }))
        })
        expect(screen.queryByRole('button', { name: 'Shared folder: new-project' })).toBeNull()
        expect(invoke).toHaveBeenLastCalledWith('local_files_revoke')
      } finally {
        await revokeLocalFiles()
        invoke.mockRestore()
        mac.mockRestore()
      }
    })

    it('hides Upload file for the hosted agent, which takes no attachments', () => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedAgent: hostedAgent })
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )

      openAddMenu()

      expect(screen.getByRole('menuitem', { name: 'Connections' })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'Upload file' })).toBeNull()
    })
  })

  describe.each([
    [true, false],
    [false, true],
  ])('add menu, minimalMode: %s', (minimalMode, present) => {
    beforeEach(() => {
      useConfigStore.setState({ config: { minimalMode } })
    })

    afterEach(() => {
      useConfigStore.setState({ config: {}, configLoaded: false })
    })

    it(`${present ? 'shows' : 'hides'} the add menu for an agent that takes no attachments`, () => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedAgent: hostedAgent })
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )

      expect(screen.queryByRole('button', { name: 'Add to chat' }) !== null).toBe(present)
    })
  })

  describe.each([
    [true, false],
    [false, true],
  ])('voice mode button, minimalMode: %s', (minimalMode, present) => {
    beforeEach(() => {
      // An earlier test's persisted draft would swap the voice button for Send.
      localStorage.clear()
    })

    afterEach(() => {
      useConfigStore.setState({ config: {}, configLoaded: false })
    })

    it(`${present ? 'shows' : 'hides'} the button in the empty composer`, () => {
      useConfigStore.setState({ config: minimalMode ? { minimalMode } : {}, configLoaded: true })
      const { mockUseChat } = setupStore()
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )

      expect(screen.queryByRole('button', { name: 'Start voice mode' }) !== null).toBe(present)
    })
  })

  it('renders no voice mode button until config settles', () => {
    localStorage.clear()
    useConfigStore.setState({ config: {}, configLoaded: false })
    const { mockUseChat } = setupStore()
    render(
      <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
      { wrapper: TestWrapper },
    )

    expect(screen.queryByRole('button', { name: 'Start voice mode' })).toBeNull()
  })

  describe('clipboard paste', () => {
    type ClipboardItemInit = { kind: string; type: string; getAsFile: () => File | null }

    /** Dispatch a paste on the textarea with a stubbed clipboard, spying on preventDefault. */
    const pasteItems = (textarea: HTMLTextAreaElement, items: ClipboardItemInit[]) => {
      const pasteEvent = createEvent.paste(textarea, {
        clipboardData: { items, files: items.map((i) => i.getAsFile()).filter(Boolean) },
      })
      const preventDefaultSpy = mock(() => {})
      Object.defineProperty(pasteEvent, 'preventDefault', { value: preventDefaultSpy })
      act(() => {
        fireEvent(textarea, pasteEvent)
      })
      return preventDefaultSpy
    }

    /** Flush the async addFiles pipeline (IndexedDB write → setState) under fake timers. */
    const flushAttachments = async () => {
      await act(async () => {
        await getClock().runAllAsync()
      })
    }

    it('attaches a pasted image file and prevents the default text paste', async () => {
      const { mockUseChat } = setupStore()
      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      const file = new File(['data'], 'shot.png', { type: 'image/png' })
      const preventDefaultSpy = pasteItems(textarea, [{ kind: 'file', type: 'image/png', getAsFile: () => file }])
      await flushAttachments()

      expect(preventDefaultSpy).toHaveBeenCalled()
      expect(screen.getByLabelText('Remove shot.png')).toBeInTheDocument()
    })

    it('synthesizes a filename for a nameless clipboard image', async () => {
      const { mockUseChat } = setupStore()
      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      const file = new File(['data'], '', { type: 'image/png' })
      pasteItems(textarea, [{ kind: 'file', type: 'image/png', getAsFile: () => file }])
      await flushAttachments()

      expect(screen.getByLabelText(/Remove pasted-image-.*\.png/)).toBeInTheDocument()
    })

    it('leaves a plain-text paste untouched (no attachment, no preventDefault)', () => {
      const { mockUseChat } = setupStore()
      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      const preventDefaultSpy = pasteItems(textarea, [{ kind: 'string', type: 'text/plain', getAsFile: () => null }])

      expect(preventDefaultSpy).not.toHaveBeenCalled()
    })

    describe('on Linux, where files copied in a file manager arrive by path', () => {
      const execCommand = mock(() => true)

      beforeEach(() => {
        Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true })
      })

      afterEach(() => {
        Reflect.deleteProperty(document, 'execCommand')
        execCommand.mockClear()
      })

      const pathFile = (name: string, size: number, read: () => Promise<File | null>) => ({
        name,
        type: '',
        size,
        read: mock(read),
      })

      /** Renders the composer as on Linux, with `copied` standing in for the OS clipboard's file manager entry. */
      const renderOnLinux = (
        copied: PathFile[],
        readCopiedFiles = async () => copied,
        useNativeFileDrop: (options: { onDrop: (paths: string[], links: string[]) => void }) => void = () => {},
      ) => {
        const { mockUseChat } = setupStore()
        render(
          <ChatPromptInput
            useChat={mockUseChat}
            useIsMobile={createMockUseIsMobile()}
            readsFilesByPath={() => true}
            readCopiedFiles={readCopiedFiles}
            useNativeFileDrop={useNativeFileDrop}
          />,
          { wrapper: TestWrapper },
        )
        return screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      }

      /** Pastes what WebKitGTK shows for a file manager copy or a copied link: `text/uri-list`, no file items. */
      const pasteUriList = (textarea: HTMLTextAreaElement, text: string, uriList = '') => {
        const pasteEvent = createEvent.paste(textarea, {
          clipboardData: {
            items: [],
            files: [],
            types: ['text/uri-list', 'text/plain'],
            getData: (type: string) => ({ 'text/plain': text, 'text/uri-list': uriList })[type] ?? '',
          },
        })
        const preventDefaultSpy = mock(() => {})
        Object.defineProperty(pasteEvent, 'preventDefault', { value: preventDefaultSpy })
        act(() => {
          textarea.focus()
          fireEvent(textarea, pasteEvent)
        })
        return preventDefaultSpy
      }

      it('pastes the text when no file manager copied files', async () => {
        const textarea = renderOnLinux([])
        const preventDefaultSpy = pasteUriList(textarea, 'https://example.com/report')
        await flushAttachments()

        expect(preventDefaultSpy).toHaveBeenCalled()
        expect(execCommand).toHaveBeenCalledWith('insertText', false, 'https://example.com/report')
      })

      it('pastes the text when the clipboard cannot be read for copied files', async () => {
        const consoleError = spyOn(console, 'error').mockImplementation(() => {})
        const textarea = renderOnLinux([], async () => {
          throw new Error('no clipboard')
        })
        pasteUriList(textarea, 'https://example.com/report')
        await flushAttachments()

        expect(execCommand).toHaveBeenCalledWith('insertText', false, 'https://example.com/report')
        expect(consoleError).toHaveBeenCalled()
        consoleError.mockRestore()
      })

      it('pastes the links of the uri-list when the plain text reads empty', async () => {
        const textarea = renderOnLinux([])
        pasteUriList(
          textarea,
          '',
          '# copied links\r\nhttps://example.com/a?x=1\r\nfile:///etc/passwd\r\nhttps://b.example\r\n',
        )
        await flushAttachments()

        expect(execCommand).toHaveBeenCalledWith('insertText', false, 'https://example.com/a?x=1\nhttps://b.example')
      })

      it('pastes nothing for a uri-list of local files that no file manager copied', async () => {
        const textarea = renderOnLinux([])
        pasteUriList(textarea, '', 'file:///etc/passwd\r\n')
        await flushAttachments()

        expect(execCommand).not.toHaveBeenCalled()
        expect(screen.queryByLabelText(/^Remove /)).not.toBeInTheDocument()
      })

      it('types a dragged link into the composer', async () => {
        const drop = Promise.withResolvers<(paths: string[], links: string[]) => void>()
        const textarea = renderOnLinux([], undefined, ({ onDrop }) => drop.resolve(onDrop))
        const onDrop = await drop.promise
        await act(async () => onDrop([], ['https://example.com/a?x=1']))

        expect(document.activeElement).toBe(textarea)
        expect(execCommand).toHaveBeenCalledWith('insertText', false, 'https://example.com/a?x=1')
      })

      it('drops the text when focus left the composer before the clipboard answered', async () => {
        const clipboard = Promise.withResolvers<PathFile[]>()
        const textarea = renderOnLinux([], () => clipboard.promise)
        pasteUriList(textarea, 'https://example.com/report')
        const search = document.body.appendChild(document.createElement('input'))
        search.focus()

        clipboard.resolve([])
        await flushAttachments()

        expect(execCommand).not.toHaveBeenCalled()
        search.remove()
      })

      it('attaches the copied files instead of their text', async () => {
        const textarea = renderOnLinux([pathFile('deck.pptx', 2, async () => new File(['PK'], 'deck.pptx'))])
        pasteUriList(textarea, '/home/ana/deck.pptx')
        await flushAttachments()

        expect(screen.getByLabelText('Remove deck.pptx')).toBeInTheDocument()
        expect(execCommand).not.toHaveBeenCalled()
      })

      it('refuses a copied file over the size cap without reading it', async () => {
        const huge = pathFile('huge.pptx', 26 * 1024 * 1024, async () => new File(['PK'], 'huge.pptx'))
        const textarea = renderOnLinux([huge])
        pasteUriList(textarea, '')
        await flushAttachments()

        expect(screen.getByText('"huge.pptx" is too large (max 25MB).')).toBeInTheDocument()
        expect(huge.read).not.toHaveBeenCalled()
      })

      it('never reads a copied file of a type it refuses', async () => {
        const page = pathFile('page.html', 6, async () => new File(['<html>'], 'page.html'))
        const textarea = renderOnLinux([page])
        pasteUriList(textarea, '')
        await flushAttachments()

        expect(screen.getByText('"page.html" isn\'t a supported file type.')).toBeInTheDocument()
        expect(page.read).not.toHaveBeenCalled()
      })

      it('names a copied file it cannot read and still attaches the rest', async () => {
        const textarea = renderOnLinux([
          pathFile('locked.docx', 4, async () => null),
          pathFile('deck.pptx', 2, async () => new File(['PK'], 'deck.pptx')),
        ])
        pasteUriList(textarea, '')
        await flushAttachments()

        expect(screen.getByText('Couldn\'t read "locked.docx".')).toBeInTheDocument()
        expect(screen.getByLabelText('Remove deck.pptx')).toBeInTheDocument()
      })

      it('reads no file past the attachment limit', async () => {
        const files = Array.from({ length: 11 }, (_, index) =>
          pathFile(`deck-${index}.pptx`, 2, async () => new File(['PK'], `deck-${index}.pptx`)),
        )
        const textarea = renderOnLinux(files)
        pasteUriList(textarea, '')
        await flushAttachments()

        expect(screen.getByText('You can attach up to 10 files.')).toBeInTheDocument()
        expect(files[10].read).not.toHaveBeenCalled()
      })
    })

    it('rejects an unsupported pasted file type with an error banner', async () => {
      const { mockUseChat } = setupStore()
      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      const file = new File(['<html>'], 'page.html', { type: 'text/html' })
      pasteItems(textarea, [{ kind: 'file', type: 'text/html', getAsFile: () => file }])
      await flushAttachments()

      expect(screen.getByText(/isn't a supported file type/)).toBeInTheDocument()
    })

    // The Office script tool tells the model a user cannot attach .xlsm (`describeTool` in
    // src/office/office-script-tool.ts). Update that sentence if this test changes.
    it.each([['application/vnd.ms-excel.sheet.macroEnabled.12'], ['']])(
      'rejects a macro workbook pasted as %p',
      async (type) => {
        const { mockUseChat } = setupStore()
        render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
          wrapper: TestWrapper,
        })

        const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
        const file = new File(['PK'], 'macros.xlsm', { type })
        pasteItems(textarea, [{ kind: 'file', type, getAsFile: () => file }])
        await flushAttachments()

        expect(screen.getByText(/isn't a supported file type/)).toBeInTheDocument()
      },
    )

    it.each([['application/vnd.openxmlformats-officedocument.presentationml.presentation'], ['']])(
      'attaches a presentation pasted as %p',
      async (type) => {
        const { mockUseChat } = setupStore()
        render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
          wrapper: TestWrapper,
        })

        const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
        const file = new File(['PK'], 'deck.pptx', { type })
        pasteItems(textarea, [{ kind: 'file', type, getAsFile: () => file }])
        await flushAttachments()

        expect(screen.getByLabelText('Remove deck.pptx')).toBeInTheDocument()
      },
    )

    it('lets a file paste fall through untouched for the hosted agent', async () => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedAgent: hostedAgent })
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )

      const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
      const file = new File(['data'], 'shot.png', { type: 'image/png' })
      const preventDefaultSpy = pasteItems(textarea, [{ kind: 'file', type: 'image/png', getAsFile: () => file }])
      await flushAttachments()

      expect(preventDefaultSpy).not.toHaveBeenCalled()
      expect(screen.queryByLabelText('Remove shot.png')).toBeNull()
    })

    it.each([
      ['the hosted agent', hostedAgent, false],
      ['the built-in agent', builtInAgent, true],
    ])('on a file drop, %s attaches it: %p', async (_label, agent, attaches) => {
      const { mockUseChat } = setupStore()
      useChatStore.getState().updateSession('thread-1', { selectedAgent: agent })
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        { wrapper: TestWrapper },
      )

      const textarea = screen.getByPlaceholderText('Ask me anything…')
      const file = new File(['data'], 'dropped.png', { type: 'image/png' })
      const dataTransfer = { types: ['Files'], files: [file] }
      const dragOver = createEvent.dragOver(textarea, { dataTransfer })
      fireEvent(textarea, dragOver)
      expect(dragOver.defaultPrevented).toBe(true)
      expect(screen.queryByText('Drop file to attach') !== null).toBe(attaches)
      fireEvent.dragLeave(textarea)
      expect(screen.queryByText('Drop file to attach')).toBeNull()
      fireEvent.dragOver(textarea, { dataTransfer })
      const drop = createEvent.drop(textarea, { dataTransfer })
      fireEvent(textarea, drop)
      expect(drop.defaultPrevented).toBe(true)
      await flushAttachments()

      expect(screen.queryByLabelText('Remove dropped.png') !== null).toBe(attaches)
      expect(screen.queryByText('Drop file to attach')).toBeNull()
    })

    it('preserves native text dragging without showing the file-drop hint', () => {
      const { mockUseChat } = setupStore()
      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })
      const textarea = screen.getByPlaceholderText('Ask me anything…')
      const dataTransfer = { types: ['text/plain'], files: [] }
      const dragOver = createEvent.dragOver(textarea, { dataTransfer })
      const drop = createEvent.drop(textarea, { dataTransfer })
      fireEvent(textarea, dragOver)
      expect(screen.queryByText('Drop file to attach')).toBeNull()
      fireEvent(textarea, drop)
      expect(dragOver.defaultPrevented).toBe(false)
      expect(drop.defaultPrevented).toBe(false)
    })

    describe('files queued before the chat moved to the hosted agent', () => {
      /** Queue an image on the built-in agent, then move the chat onto the hosted agent. */
      const renderWithQueuedImageOnHostedAgent = async () => {
        const { mockUseChat, mockChatInstance } = setupStore()
        const { container } = render(
          <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
          { wrapper: TestWrapper },
        )
        const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
        const file = new File(['data'], 'queued.png', { type: 'image/png' })
        pasteItems(textarea, [{ kind: 'file', type: 'image/png', getAsFile: () => file }])
        await flushAttachments()
        fireEvent.change(textarea, { target: { value: 'What is in this picture?' } })
        act(() => {
          useChatStore.getState().updateSession('thread-1', { selectedAgent: hostedAgent })
        })
        const submit = async () => {
          await act(async () => {
            fireEvent.submit(container.querySelector('form')!)
          })
        }
        return { sendMessage: mockChatInstance.sendMessage, submit }
      }

      it('keeps the queued file visible, says why, and holds the send', async () => {
        const { sendMessage, submit } = await renderWithQueuedImageOnHostedAgent()

        expect(screen.getByLabelText('Remove queued.png')).toBeInTheDocument()
        expect(screen.getByRole('alert')).toHaveTextContent(
          `${hostedAgent.name} can't take attachments. Remove the attached files to send.`,
        )
        await submit()
        expect(sendMessage).not.toHaveBeenCalled()
      })

      it('sends again once the queued file is removed', async () => {
        const { sendMessage, submit } = await renderWithQueuedImageOnHostedAgent()

        fireEvent.click(screen.getByLabelText('Remove queued.png'))
        await flushAttachments()

        expect(screen.queryByRole('alert')).toBeNull()
        await submit()
        expect(sendMessage).toHaveBeenCalledTimes(1)
      })
    })

    describe('image support gate', () => {
      /** Render with a fixed image-support check, attach an image, and type a prompt. */
      const renderWithImage = async (check: ImageSupportCheck) => {
        const { mockUseChat, mockChatInstance } = setupStore()
        const { container } = render(
          <ChatPromptInput
            useChat={mockUseChat}
            useIsMobile={createMockUseIsMobile()}
            useImageSupportCheck={() => check}
          />,
          { wrapper: TestWrapper },
        )
        const textarea = screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
        const file = new File(['data'], 'birds.jpeg', { type: 'image/jpeg' })
        pasteItems(textarea, [{ kind: 'file', type: 'image/jpeg', getAsFile: () => file }])
        await flushAttachments()
        fireEvent.change(textarea, { target: { value: 'Tell me about this image' } })
        const submit = async () => {
          await act(async () => {
            fireEvent.submit(container.querySelector('form')!)
          })
        }
        return { sendMessage: mockChatInstance.sendMessage, submit }
      }

      it('blocks the send and says why when the model can’t read images', async () => {
        const { sendMessage, submit } = await renderWithImage({ notice: 'unsupported', tryAnyway: undefined })

        expect(screen.getByRole('alert')).toHaveTextContent(
          "Test Model can't read images. Switch to a model that can, or remove the image.",
        )
        expect(screen.queryByRole('button', { name: 'Try anyway' })).toBeNull()
        await submit()
        expect(sendMessage).not.toHaveBeenCalled()
      })

      it('offers to try anyway when detection made the call', async () => {
        const tryAnyway = mock(() => {})
        await renderWithImage({ notice: 'unsupported', tryAnyway })

        fireEvent.click(screen.getByRole('button', { name: 'Try anyway' }))
        expect(tryAnyway).toHaveBeenCalledTimes(1)
      })

      it('holds the send while the model is being checked', async () => {
        const { sendMessage, submit } = await renderWithImage({ notice: 'checking', tryAnyway: undefined })

        expect(screen.getByText('Checking whether Test Model can read images…')).toBeInTheDocument()
        await submit()
        expect(sendMessage).not.toHaveBeenCalled()
      })

      it('sends the image when nothing rules it out', async () => {
        const { sendMessage, submit } = await renderWithImage({ notice: undefined, tryAnyway: undefined })

        expect(screen.queryByText(/can't read images|Checking whether/)).toBeNull()
        await submit()
        expect(sendMessage).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('new-chat focus request', () => {
    // Typed against the real hooks so a router signature change is a compile
    // error rather than a fake drifting out of shape.
    const fakeUseLocation =
      (state: unknown): typeof import('react-router').useLocation =>
      () => ({ pathname: '/chats/new', search: '', hash: '', state, key: 'test' })

    const renderWithState = (state: unknown, closeMobileSidebar?: () => Promise<void>) => {
      const { mockUseChat } = setupStore()
      const navigate = mock(() => {})
      const showAndroidKeyboard = mock(async () => {})
      render(
        <ChatPromptInput
          useChat={mockUseChat}
          useSidebar={closeMobileSidebar ? () => ({ closeMobileSidebar }) : undefined}
          showAndroidKeyboard={showAndroidKeyboard}
          // Mobile viewport: mount-time autoFocus is off, so focus can only
          // come from the navigation request under test.
          useIsMobile={createMockUseIsMobile(true)}
          useLocation={fakeUseLocation(state)}
          useNavigate={(() => navigate) as unknown as typeof import('react-router').useNavigate}
        />,
        { wrapper: TestWrapper },
      )
      return { navigate, showAndroidKeyboard, textarea: screen.getByPlaceholderText('Ask me anything…') }
    }

    it('focuses the composer a frame after the navigation asks for it', async () => {
      const { textarea } = renderWithState({ focusComposer: true })

      expect(textarea).not.toHaveFocus()
      await act(async () => {
        await getClock().tickAsync(20)
      })

      expect(textarea).toHaveFocus()
    })

    it('asks for the Android keyboard once the composer has focus', async () => {
      const { textarea, showAndroidKeyboard } = renderWithState({ focusComposer: true })
      const focusAtCall: boolean[] = []
      showAndroidKeyboard.mockImplementation(async () => {
        focusAtCall.push(document.activeElement === textarea)
      })

      await act(async () => {
        await getClock().tickAsync(20)
      })

      expect(focusAtCall).toEqual([true])
    })

    it('waits for the mobile drawer to finish closing before focusing', async () => {
      const drawerClosed = Promise.withResolvers<void>()
      const closeMobileSidebar = mock(() => drawerClosed.promise)
      const { textarea } = renderWithState({ focusComposer: true }, closeMobileSidebar)

      act(() => {
        getClock().tick(20)
      })
      // The open drawer makes the composer inert, so focusing now would be dropped.
      expect(closeMobileSidebar).toHaveBeenCalledTimes(1)
      expect(textarea).not.toHaveFocus()

      await act(async () => {
        drawerClosed.resolve()
        await getClock().tickAsync(20)
      })

      expect(textarea).toHaveFocus()
    })

    it('consumes the request so back/forward cannot re-raise the keyboard', async () => {
      const { navigate } = renderWithState({ focusComposer: true })

      await act(async () => {
        await getClock().tickAsync(20)
      })

      expect(navigate).toHaveBeenCalledWith('/chats/new', { replace: true, state: {} })
    })

    it('leaves focus alone when the navigation carries no request', () => {
      const { textarea, navigate, showAndroidKeyboard } = renderWithState(null)

      act(() => {
        getClock().tick(20)
      })

      expect(textarea).not.toHaveFocus()
      expect(navigate).not.toHaveBeenCalled()
      expect(showAndroidKeyboard).not.toHaveBeenCalled()
    })
  })

  describe('pending prompt', () => {
    afterEach(() => usePendingPromptStore.setState({ promptsByThread: {} }))

    const renderComposer = () => {
      const { mockUseChat } = setupStore()
      render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile(true)} />, {
        wrapper: TestWrapper,
      })
      return screen.getByPlaceholderText('Ask me anything…') as HTMLTextAreaElement
    }

    it('places a focused proposal with the caret at its end', async () => {
      const textarea = renderComposer()

      act(() => setPendingPrompt('thread-1', '1. Which topics? — ', { focus: true }))
      await act(() => getClock().tickAsync(20))

      expect(textarea.value).toBe('1. Which topics? — ')
      expect(textarea).toHaveFocus()
      expect(textarea.selectionStart).toBe(textarea.value.length)
    })

    it('leaves focus alone for a proposal that does not ask for it', async () => {
      const textarea = renderComposer()

      act(() => setPendingPrompt('thread-1', 'explain this chart'))
      await act(() => getClock().tickAsync(20))

      expect(textarea.value).toBe('explain this chart')
      expect(textarea).not.toHaveFocus()
    })
  })

  describe('dependency injection', () => {
    it('should accept injected useChat', () => {
      const { mockUseChat } = setupStore()

      const { container } = render(<ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} />, {
        wrapper: TestWrapper,
      })

      expect(container.querySelector('form')).not.toBeNull()
    })

    it('should accept injected useContextTracking', () => {
      const { mockUseChat } = setupStore()

      const { container } = render(
        <ChatPromptInput
          useChat={mockUseChat}
          useContextTracking={createMockUseContextTracking()}
          useIsMobile={createMockUseIsMobile()}
        />,
        { wrapper: TestWrapper },
      )

      expect(container.querySelector('form')).not.toBeNull()
    })
  })

  describe('with no usable model', () => {
    const renderWithoutModel = async () => {
      const { mockUseChat, mockModel } = setupStore()
      useChatStore.getState().setModels([])
      render(
        <ChatPromptInput useChat={mockUseChat} useIsMobile={createMockUseIsMobile()} useWarmAcpCommands={noWarmUp} />,
        {
          wrapper: TestWrapper,
        },
      )
      await act(async () => {
        await getClock().runAllAsync()
      })
      return mockModel
    }

    it('offers to add a model while members may add their own', async () => {
      await renderWithoutModel()
      expect(screen.getByRole('button', { name: 'add a model' })).toBeInTheDocument()
    })

    it('asks the admin, with no add-a-model link, when the org turns personal models off', async () => {
      await getDb().insert(orgPoliciesTable).values({ id: 'personal_models_allowed', value: 'false' })
      await renderWithoutModel()
      expect(
        screen.getByText("Your organization hasn't given you a model yet. Ask your administrator."),
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'add a model' })).toBeNull()
    })
  })
})
