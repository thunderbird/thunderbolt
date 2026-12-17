/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * `createAgentRoutingFetch` dispatch tests. Verifies the `customFetch` the AI
 * SDK consumes correctly routes each `chat.sendMessage(...)` to the cached
 * `AgentAdapter` for the session's currently-selected agent, rebuilds when the
 * user switches agents mid-thread, and persists ACP `sessionId` via the DAL.
 *
 * DI is via the exported `CreateChatInstanceDeps` — no `mock.module()`, no
 * `Chat` instance, no real `aiFetchStreamingResponse` invocation.
 */

import '@/testing-library'

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { resetStore } from '@/test-utils/chat-store-mocks'
import { builtInAgent } from '@/defaults/agents'
import { defaultSkillOfficeXlsx } from '@/defaults/skills'
import { createSkill } from '@/dal/skills'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { orgAgentsTable, orgSkillsTable } from '@/db/tables'
import type { OrgAgentCategory } from '@shared/org-agents'
import { maxProjectInstructionsLength } from '@/dal/projects'
import type { HttpClient } from '@/lib/http'
import type { FetchFn } from '@/lib/proxy-fetch'
import type { Agent, AgentAdapter, AgentAdapterContext } from '@/types/acp'
import type { ChatThread, Model, ThunderboltUIMessage } from '@/types'
import type { Chat } from '@ai-sdk/react'
import {
  clearDebugTranscriptRecorder,
  getDebugTranscriptNotes,
  setDebugTranscriptCaptureEnabled,
} from '@/debug-transcript/recorder'
import { createAgentRoutingFetch } from './chat-instance'
import { withChatThreadWrite } from './chat-thread-write'

const remoteAgent: Agent = {
  id: 'remote-foo',
  name: 'Remote Foo',
  type: 'remote-acp',
  transport: 'websocket',
  url: 'wss://example.test/ws',
  description: null,
  icon: null,
  isSystem: 0,
  enabled: 1,
  deletedAt: null,
  userId: 'u1',
}

const otherRemoteAgent: Agent = {
  ...remoteAgent,
  id: 'remote-bar',
  name: 'Remote Bar',
}

const mockModel: Model = {
  id: 'model-1',
  provider: 'openai',
  name: 'Test Model',
  model: 'gpt-4',
  apiKey: 'test-key',
  isSystem: 0,
  enabled: 1,
  isConfidential: 0,
} as Model

const mockChatInstance = {
  id: 'thread-1',
  messages: [] as ThunderboltUIMessage[],
} as unknown as Chat<ThunderboltUIMessage>

const httpClient: HttpClient = {} as HttpClient
const getProxyFetch: () => FetchFn = () => (async () => new Response('ok')) as unknown as FetchFn
const saveMessages = mock(async () => {})
const isAgentActive = async () => true

/** Build an `AgentAdapter` that records every fetch + tracks disconnect. */
const buildFakeAdapter = (agent: Agent) => {
  const fetch = mock(async () => new Response('streamed'))
  const disconnect = mock(() => {})
  const adapter: AgentAdapter = {
    agent,
    capabilities: null,
    fetch: fetch as unknown as AgentAdapter['fetch'],
    ensureSession: async () => {},
    disconnect,
  }
  return { adapter, fetch, disconnect }
}

const hydrateSessionWith = (
  id: string,
  agent: Agent,
  chatThread: ChatThread | null = null,
  projectId: string | null = null,
) => {
  const session: ChatSession = {
    chatInstance: mockChatInstance,
    chatThread,
    connectionStatus: 'idle',
    connectionError: null,
    id,
    pendingPermission: null,
    miniAppApprovalQueue: [],
    skillDeleteQueue: [],
    retryCount: 0,
    retriesExhausted: false,
    openingPromptId: null,
    stopping: false,
    selectedAgent: agent,
    agentChosenByUser: false,
    selectedModel: mockModel,
    projectId,
    miniAppId: null,
    triggerData: null,
  }
  useChatStore.setState({
    currentSessionId: id,
    getMcpClients: () => [],
    models: [mockModel],
    sessions: new Map([[id, session]]),
  })
}

describe('createAgentRoutingFetch', () => {
  beforeEach(setupTestDatabase)
  afterEach(teardownTestDatabase)

  it.each([
    ['managed-http', 'hosted'],
    ['remote-acp', 'acp'],
  ] as const)('records a %s turn in the debug transcript as engine %p', async (type, engine) => {
    resetStore()
    clearDebugTranscriptRecorder()
    setDebugTranscriptCaptureEnabled(true)
    const agent: Agent = { ...remoteAgent, type, isSystem: type === 'managed-http' ? 1 : 0 }
    const { adapter } = buildFakeAdapter(agent)
    hydrateSessionWith('t-engine', agent)
    const customFetch = createAgentRoutingFetch(
      't-engine',
      saveMessages,
      httpClient,
      getProxyFetch,
      {
        getChatReasoningEffort: async () => undefined,
        getAvailableModels: async () => useChatStore.getState().models,
        isAgentActive,
        connectToAgent: mock(async () => adapter) as never,
      },
      { getDebugTranscriptTraceId: () => 'trace-engine' },
    )

    try {
      await customFetch('/chat', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] }),
      })

      expect(getDebugTranscriptNotes('t-engine')[0]?.engine).toBe(engine)
    } finally {
      setDebugTranscriptCaptureEnabled(false)
    }
  })

  it('reuses a web-tool budget across revision-incrementing retries and refreshes it for restarted turns', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(builtInAgent)
    const connectToAgent = mock(async () => adapter)
    hydrateSessionWith('t-web-budget', builtInAgent)
    const routingState = { regenerationRevision: 0, webToolBudgetRevision: 0 }
    const customFetch = createAgentRoutingFetch(
      't-web-budget',
      saveMessages,
      httpClient,
      getProxyFetch,
      {
        getChatReasoningEffort: async () => undefined,
        getAvailableModels: async () => useChatStore.getState().models,
        isAgentActive,
        connectToAgent: connectToAgent as never,
      },
      routingState,
    )
    const request = (id: string, text: string): RequestInit => ({
      method: 'POST',
      body: JSON.stringify({ messages: [{ id, role: 'user', parts: [{ type: 'text', text }] }] }),
    })

    await customFetch('/chat', request('message-1', '/search topic'))
    routingState.regenerationRevision++
    await customFetch('/chat', request('message-1', '/search topic'))
    await customFetch('/chat', request('message-2', 'new topic'))
    routingState.webToolBudgetRevision++
    routingState.regenerationRevision++
    await customFetch('/chat', request('message-2', 'new topic'))

    const budgets = adapterFetch.mock.calls.map(
      (call) => (call as unknown as [RequestInit, AgentAdapterContext])[1].webToolBudget,
    )
    expect(budgets[0]).toBeDefined()
    expect(budgets[1]).toBe(budgets[0])
    expect(budgets[2]).not.toBe(budgets[1])
    expect(budgets[3]).not.toBe(budgets[2])
    expect(budgets[0]?.intent).toBe('search')
    expect(budgets[2]?.intent).toBe('auto')
  })

  it('sends the agent a stop marker after a prompt the user stopped', async () => {
    resetStore()
    const sentBodies: string[] = []
    const adapter: AgentAdapter = {
      ...buildFakeAdapter(builtInAgent).adapter,
      fetch: async (init) => {
        sentBodies.push(String(init.body))
        return new Response('streamed')
      },
    }
    hydrateSessionWith('t-stopped', builtInAgent)
    const customFetch = createAgentRoutingFetch('t-stopped', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: async () => adapter,
    })
    const messages: ThunderboltUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Write an essay' }], metadata: { stoppedByUser: true } },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Which city?' }] },
    ]

    await customFetch('/chat', { method: 'POST', body: JSON.stringify({ id: 't-stopped', messages }) })

    const sent: { id: string; messages: ThunderboltUIMessage[] } = JSON.parse(sentBodies[0]!)
    expect(sent.id).toBe('t-stopped')
    expect(sent.messages.map((message) => message.id)).toEqual(['u1', 'u1-stopped', 'u2'])
  })

  it('passes the current regenerate revision without changing it on normal sends', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(builtInAgent)
    const connectToAgent = mock(async () => adapter)
    hydrateSessionWith('t-revision', builtInAgent)
    const regeneration = { regenerationRevision: 0 }
    const customFetch = createAgentRoutingFetch(
      't-revision',
      saveMessages,
      httpClient,
      getProxyFetch,
      {
        getChatReasoningEffort: async () => undefined,
        getAvailableModels: async () => useChatStore.getState().models,
        isAgentActive,
        connectToAgent: connectToAgent as never,
      },
      regeneration,
    )
    const init: RequestInit = { method: 'POST', body: JSON.stringify({ messages: [] }) }

    await customFetch('/chat', init)
    await customFetch('/chat', init)
    regeneration.regenerationRevision++
    await customFetch('/chat', init)

    const revisions = adapterFetch.mock.calls.map(
      (call) => (call as unknown as [RequestInit, AgentAdapterContext])[1].regenerationRevision,
    )
    expect(revisions).toEqual([0, 0, 1])
  })

  it('routes built-in agent through connectToAgent with type "built-in"', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(builtInAgent)
    const connectToAgent = mock(async (_agent: Agent) => adapter)
    hydrateSessionWith('t-built-in', builtInAgent)

    const customFetch = createAgentRoutingFetch('t-built-in', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
    })

    const init: RequestInit = { method: 'POST', body: '{}' }
    await customFetch('/chat', init)

    expect(connectToAgent).toHaveBeenCalledTimes(1)
    expect(connectToAgent.mock.calls[0]?.[0]).toBe(builtInAgent)
    expect(connectToAgent.mock.calls[0]?.[0]?.type).toBe('built-in')
    expect(adapterFetch).toHaveBeenCalledTimes(1)
  })

  it('routes remote-acp agent through connectToAgent with type "remote-acp"', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async (_agent: Agent) => adapter)
    hydrateSessionWith('t-remote', remoteAgent)

    const customFetch = createAgentRoutingFetch('t-remote', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
    })

    await customFetch('/chat', { method: 'POST', body: '{}' })

    expect(connectToAgent).toHaveBeenCalledTimes(1)
    expect(connectToAgent.mock.calls[0]?.[0]?.type).toBe('remote-acp')
    expect(adapterFetch).toHaveBeenCalledTimes(1)
  })

  it('reuses the cached adapter across sequential fetches with the same agent', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async (_agent: Agent) => adapter)
    hydrateSessionWith('t-cache', remoteAgent)

    const customFetch = createAgentRoutingFetch('t-cache', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
    })

    await customFetch('/chat', { method: 'POST', body: '{}' })
    await customFetch('/chat', { method: 'POST', body: '{}' })
    await customFetch('/chat', { method: 'POST', body: '{}' })

    expect(connectToAgent).toHaveBeenCalledTimes(1)
    expect(adapterFetch).toHaveBeenCalledTimes(3)
  })

  it('routes to the new agent WITHOUT disconnecting the previous one when selectedAgent changes mid-session', async () => {
    resetStore()
    const first = buildFakeAdapter(remoteAgent)
    const second = buildFakeAdapter(otherRemoteAgent)

    const connectToAgent = mock(async (agent: Agent) => (agent.id === remoteAgent.id ? first.adapter : second.adapter))

    hydrateSessionWith('t-switch', remoteAgent)

    const customFetch = createAgentRoutingFetch('t-switch', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
    })

    await customFetch('/chat', { method: 'POST', body: '{}' })
    expect(first.fetch).toHaveBeenCalledTimes(1)
    expect(first.disconnect).not.toHaveBeenCalled()

    // User switches to a different agent on the same thread. The previous
    // agent's shared connection must stay warm — other threads may use it.
    // Update the in-memory selection directly (this DB-free DI suite doesn't
    // register a database; `setSelectedAgent` now persists the last-used agent
    // via the DAL, which routing doesn't depend on).
    hydrateSessionWith('t-switch', otherRemoteAgent)

    await customFetch('/chat', { method: 'POST', body: '{}' })
    expect(first.disconnect).not.toHaveBeenCalled()
    expect(connectToAgent).toHaveBeenCalledTimes(2)
    expect(second.fetch).toHaveBeenCalledTimes(1)
  })

  it('persists ACP sessionId via updateChatThread when onAcpSessionId is invoked by the adapter', async () => {
    resetStore()
    const chatThread = { id: 'thread-77', acpSessionId: null } as ChatThread
    const disconnect = mock(() => {})
    const fakeDb = { __id: 'fake-db' } as never

    // `onAcpSessionId` now travels on the per-FETCH context (the shared
    // connection resolves a session per thread), so capture it there.
    let capturedOnAcpSessionId: ((id: string) => Promise<void>) | null = null
    const fetch = mock(async (_init: RequestInit, ctx: { onAcpSessionId: (id: string) => Promise<void> }) => {
      capturedOnAcpSessionId = ctx.onAcpSessionId
      return new Response('streamed')
    })
    const connectToAgent = mock(
      async () =>
        ({
          agent: remoteAgent,
          capabilities: null,
          fetch: fetch as unknown as AgentAdapter['fetch'],
          ensureSession: async () => {},
          disconnect,
        }) as AgentAdapter,
    )

    const updateChatThread = mock(async () => {})

    hydrateSessionWith('thread-77', remoteAgent, chatThread)

    const customFetch = createAgentRoutingFetch('thread-77', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      updateChatThread: updateChatThread as never,
      getDb: (() => fakeDb) as never,
    })

    await customFetch('/chat', { method: 'POST', body: '{}' })

    expect(capturedOnAcpSessionId).not.toBeNull()

    // Simulate the adapter calling back with a fresh ACP session id.
    await capturedOnAcpSessionId!('acp-sess-xyz')

    expect(updateChatThread).toHaveBeenCalledTimes(1)
    const call = updateChatThread.mock.calls[0] as unknown as [unknown, string, { acpSessionId: string }]
    expect(call[0]).toBe(fakeDb)
    expect(call[1]).toBe('thread-77')
    expect(call[2]).toMatchObject({ acpSessionId: 'acp-sess-xyz' })
  })

  it('saves the user message before invoking the adapter (built-in agent)', async () => {
    resetStore()
    const order: string[] = []
    const saveMessagesSpy = mock(async (_args: { id: string; messages: ThunderboltUIMessage[] }) => {
      order.push('save')
    })
    const adapterFetch = mock(async () => {
      order.push('fetch')
      return new Response('streamed')
    })
    const adapter: AgentAdapter = {
      agent: builtInAgent,
      capabilities: null,
      fetch: adapterFetch as unknown as AgentAdapter['fetch'],
      ensureSession: async () => {},
      disconnect: mock(() => {}),
    }
    const connectToAgent = mock(async () => adapter)
    hydrateSessionWith('t-save-builtin', builtInAgent)

    const userMessage: ThunderboltUIMessage = {
      id: 'msg-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Hello world' }],
    }

    const customFetch = createAgentRoutingFetch('t-save-builtin', saveMessagesSpy, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
    })

    await customFetch('/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [userMessage], id: 't-save-builtin' }),
    })

    expect(saveMessagesSpy).toHaveBeenCalledTimes(1)
    expect(saveMessagesSpy.mock.calls[0]?.[0]).toEqual({ id: 't-save-builtin', messages: [userMessage] })
    expect(order).toEqual(['save', 'fetch'])
  })

  it('saves the user message before invoking the adapter (remote-acp agent)', async () => {
    resetStore()
    const saveMessagesSpy = mock(async (_args: { id: string; messages: ThunderboltUIMessage[] }) => {})
    const { adapter } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async () => adapter)
    hydrateSessionWith('t-save-remote', remoteAgent)

    const userMessage: ThunderboltUIMessage = {
      id: 'msg-1',
      role: 'user',
      parts: [{ type: 'text', text: 'ACP question' }],
    }

    const customFetch = createAgentRoutingFetch('t-save-remote', saveMessagesSpy, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
    })

    await customFetch('/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [userMessage], id: 't-save-remote' }),
    })

    expect(saveMessagesSpy).toHaveBeenCalledTimes(1)
    expect(saveMessagesSpy.mock.calls[0]?.[0]).toEqual({ id: 't-save-remote', messages: [userMessage] })
  })

  it('persists acpSessionId by thread id even on a new chat whose in-memory chatThread snapshot is null', async () => {
    resetStore()
    const disconnect = mock(() => {})
    const fakeDb = { __id: 'fake-db' } as never

    let capturedOnAcpSessionId: ((id: string) => Promise<void>) | null = null
    const fetch = mock(async (_init: RequestInit, ctx: { onAcpSessionId: (id: string) => Promise<void> }) => {
      capturedOnAcpSessionId = ctx.onAcpSessionId
      return new Response('streamed')
    })
    const connectToAgent = mock(
      async () =>
        ({
          agent: remoteAgent,
          capabilities: null,
          fetch: fetch as unknown as AgentAdapter['fetch'],
          ensureSession: async () => {},
          disconnect,
        }) as AgentAdapter,
    )

    const updateChatThread = mock(async () => {})

    // A brand-new chat: the store's `chatThread` snapshot is still null, but
    // `saveMessages` creates the row, so the fresh ACP id must still persist —
    // otherwise resume/load could never fire on the next reconnect.
    hydrateSessionWith('t-no-thread', remoteAgent, null)

    const customFetch = createAgentRoutingFetch('t-no-thread', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      updateChatThread: updateChatThread as never,
      getDb: (() => fakeDb) as never,
    })

    await customFetch('/chat', { method: 'POST', body: '{}' })
    await capturedOnAcpSessionId!('any-sess')

    expect(updateChatThread).toHaveBeenCalledTimes(1)
    expect(updateChatThread).toHaveBeenCalledWith(fakeDb, 't-no-thread', { acpSessionId: 'any-sess' })
  })

  it('resolves user-skill instructions into the fetch context for a remote-acp agent', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async () => adapter)
    const getAllSkills = mock(async () => [
      { id: 's1', name: 'tell-a-joke', description: 'd', instruction: 'Tell a cat joke.', enabled: 1 },
    ])
    hydrateSessionWith('t-skill', remoteAgent)

    const customFetch = createAgentRoutingFetch('t-skill', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      getAllSkills: getAllSkills as never,
      getDb: (() => ({})) as never,
    })

    const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: '/tell-a-joke' }] }] })
    await customFetch('/chat', { method: 'POST', body })

    const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { skillInstructions?: string[] }]
    expect(ctx.skillInstructions).toEqual(['Tell a cat joke.'])
  })

  it.each([
    ['sealed', undefined],
    ['extensible', ['Tell a cat joke.']],
  ] as [OrgAgentCategory, string[] | undefined][])(
    'gives a %s org agent the forced skill instructions: %p',
    async (category, expected) => {
      await setupTestDatabase()
      try {
        resetStore()
        const orgAgent: Agent = { ...remoteAgent, id: 'org-agent', isSystem: 1, orgCategory: 'extensible' }
        await getDb().insert(orgAgentsTable).values({
          id: orgAgent.id,
          name: 'Org',
          url: orgAgent.url!,
          category,
          type: 'remote-acp',
          origin: 'admin',
        })
        const { adapter, fetch: adapterFetch } = buildFakeAdapter(orgAgent)
        const getAllSkills = mock(async () => [
          { id: 's1', name: 'tell-a-joke', description: 'd', instruction: 'Tell a cat joke.', enabled: 1 },
        ])
        hydrateSessionWith('t-org-skill', orgAgent)

        const customFetch = createAgentRoutingFetch('t-org-skill', saveMessages, httpClient, getProxyFetch, {
          getAvailableModels: async () => useChatStore.getState().models,
          getChatReasoningEffort: async () => undefined,
          isAgentActive,
          connectToAgent: mock(async () => adapter) as never,
          getAllSkills: getAllSkills as never,
          getDb,
        })

        const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: '/tell-a-joke' }] }] })
        await customFetch('/chat', { method: 'POST', body })

        const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { skillInstructions?: string[] }]
        expect(ctx.skillInstructions).toEqual(expected)
      } finally {
        await teardownTestDatabase()
      }
    },
  )

  it.each(['remote-acp', 'managed-http'] as const)(
    'keeps an Office skill token from a %s agent, which has no Office tool',
    async (type) => {
      resetStore()
      const agent: Agent = { ...remoteAgent, type, isSystem: type === 'managed-http' ? 1 : 0 }
      const sent: Array<string[] | undefined> = []
      const adapter: AgentAdapter = {
        ...buildFakeAdapter(agent).adapter,
        fetch: async (_init, { skillInstructions }) => {
          sent.push(skillInstructions)
          return new Response('streamed')
        },
      }
      const getAllSkills = mock(async () => [
        { ...defaultSkillOfficeXlsx },
        { id: 's1', name: 'tell-a-joke', description: 'd', instruction: 'Tell a cat joke.', enabled: 1 },
      ])
      hydrateSessionWith('t-office-skill', agent)

      const customFetch = createAgentRoutingFetch('t-office-skill', saveMessages, httpClient, getProxyFetch, {
        getAvailableModels: async () => useChatStore.getState().models,
        getChatReasoningEffort: async () => undefined,
        isAgentActive,
        connectToAgent: mock(async () => adapter) as never,
        getAllSkills: getAllSkills as never,
        getDb: (() => ({})) as never,
      })

      const text = '/office-xlsx /tell-a-joke'
      await customFetch('/chat', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text }] }] }),
      })

      expect(sent).toEqual([['Tell a cat joke.']])
    },
  )

  // Org skills reach the built-in agent only: an ACP or hosted agent resolves `/slug` from the member's own skills.
  it.each(['remote-acp', 'managed-http'] as const)('keeps an org skill token from a %s agent', async (type) => {
    await setupTestDatabase()
    try {
      resetStore()
      await getDb()
        .insert(orgSkillsTable)
        .values({ id: 'org-1', name: 'team-joke', label: null, description: null, instruction: 'Org secret.' })
      await createSkill(getDb(), {
        name: 'tell-a-joke',
        label: 'Joke',
        description: 'd',
        instruction: 'Tell a cat joke.',
      })
      const agent: Agent = { ...remoteAgent, type, isSystem: type === 'managed-http' ? 1 : 0 }
      const sent: Array<string[] | undefined> = []
      const adapter: AgentAdapter = {
        ...buildFakeAdapter(agent).adapter,
        fetch: async (_init, { skillInstructions }) => {
          sent.push(skillInstructions)
          return new Response('streamed')
        },
      }
      hydrateSessionWith('t-org-skill', agent)

      const customFetch = createAgentRoutingFetch('t-org-skill', saveMessages, httpClient, getProxyFetch, {
        getAvailableModels: async () => useChatStore.getState().models,
        getChatReasoningEffort: async () => undefined,
        isAgentActive,
        connectToAgent: mock(async () => adapter) as never,
      })

      const text = '/team-joke /tell-a-joke'
      await customFetch('/chat', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text }] }] }),
      })

      expect(sent).toEqual([['Tell a cat joke.']])
    } finally {
      await teardownTestDatabase()
    }
  })

  it('forwards the chat’s project context to a remote-acp agent', async () => {
    // Project context was prepared only in the built-in pipeline, so switching a
    // project's chat to a remote agent silently dropped its instructions and
    // knowledge. ACP has no system channel; the adapter folds this into the prompt.
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async () => adapter)
    hydrateSessionWith('t-project', remoteAgent, null, 'p1')

    const customFetch = createAgentRoutingFetch('t-project', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      getAllSkills: (async () => []) as never,
      getDb: (() => ({})) as never,
      loadProjectContext: (async () => ({
        id: 'p1',
        siblingThreadIds: [],
        titleByThreadId: {},
        prompt: { name: 'Cabin build', instructions: 'Prefer metric units.', knowledge: [] },
      })) as never,
    })

    const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }] })
    await customFetch('/chat', { method: 'POST', body })

    const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { projectSection?: string }]
    expect(ctx.projectSection).toContain('Cabin build')
    expect(ctx.projectSection).toContain('Prefer metric units.')
  })

  it('cuts project instructions to the form limit before sending them to a remote agent', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    hydrateSessionWith('t-long-project', remoteAgent, null, 'p1')
    const customFetch = createAgentRoutingFetch('t-long-project', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: mock(async () => adapter) as never,
      getAllSkills: (async () => []) as never,
      getDb: (() => ({})) as never,
      loadProjectContext: (async () => ({
        id: 'p1',
        siblingThreadIds: [],
        titleByThreadId: new Map<string, string>(),
        prompt: { name: 'Long', instructions: 'x'.repeat(maxProjectInstructionsLength + 500) },
      })) as never,
    })
    const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }] })
    await customFetch('/chat', { method: 'POST', body })
    const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { projectSection?: string }]
    expect(ctx.projectSection?.match(/x/g)?.length).toBe(maxProjectInstructionsLength)
  })

  it.each([
    ['sealed', false],
    ['extensible', true],
  ] as [OrgAgentCategory, boolean][])('sends project instructions to a %s org agent: %p', async (category, sent) => {
    await setupTestDatabase()
    try {
      resetStore()
      const orgAgent: Agent = { ...remoteAgent, id: 'org-agent', isSystem: 1, orgCategory: category }
      await getDb().insert(orgAgentsTable).values({
        id: orgAgent.id,
        name: 'Org',
        url: orgAgent.url!,
        category,
        type: 'remote-acp',
        origin: 'admin',
      })
      const { adapter, fetch: adapterFetch } = buildFakeAdapter(orgAgent)
      const loadProjectContext = mock(async () => ({
        id: 'p1',
        siblingThreadIds: [],
        titleByThreadId: new Map<string, string>(),
        prompt: { name: 'Cabin build', instructions: 'Prefer metric units.' },
      }))
      hydrateSessionWith('t-org-project', orgAgent, null, 'p1')
      const customFetch = createAgentRoutingFetch('t-org-project', saveMessages, httpClient, getProxyFetch, {
        getAvailableModels: async () => useChatStore.getState().models,
        getChatReasoningEffort: async () => undefined,
        isAgentActive,
        connectToAgent: mock(async () => adapter) as never,
        getAllSkills: (async () => []) as never,
        getDb,
        loadProjectContext: loadProjectContext as never,
      })
      const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }] })
      await customFetch('/chat', { method: 'POST', body })
      const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { projectSection?: string }]
      expect(ctx.projectSection?.includes('Prefer metric units.') ?? false).toBe(sent)
      expect(loadProjectContext.mock.calls.length > 0).toBe(sent)
    } finally {
      await teardownTestDatabase()
    }
  })

  it('waits for an in-flight project move, then sends the new project’s context to the agent', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async () => adapter)
    hydrateSessionWith('t-moving', remoteAgent)
    const committed = Promise.withResolvers<void>()
    const move = withChatThreadWrite('t-moving', async () => {
      await committed.promise
      useChatStore.getState().updateSession('t-moving', { projectId: 'new-project' })
    })
    const loadProjectContext = mock(async () => ({
      id: 'new-project',
      siblingThreadIds: [],
      titleByThreadId: new Map<string, string>(),
      prompt: { name: 'New project', instructions: 'Use the new project.' },
    }))
    const fetch = createAgentRoutingFetch('t-moving', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      getAllSkills: (async () => []) as never,
      getDb: (() => ({})) as never,
      loadProjectContext: loadProjectContext as never,
    })
    const pending = fetch('/chat', { method: 'POST', body: JSON.stringify({ messages: [] }) })
    await Promise.resolve()
    expect(connectToAgent).not.toHaveBeenCalled()
    committed.resolve()
    await move
    await pending
    const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { projectSection?: string }]
    expect(ctx.projectSection).toContain('Use the new project.')
  })

  it('skips the project lookup for a chat that is not in a project', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(remoteAgent)
    const connectToAgent = mock(async () => adapter)
    const getDb = mock(() => ({}))
    const loadProjectContext = mock(async () => null)
    hydrateSessionWith('t-no-project', remoteAgent)

    const customFetch = createAgentRoutingFetch('t-no-project', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      getAllSkills: (async () => []) as never,
      getDb: getDb as never,
      loadProjectContext: loadProjectContext as never,
    })

    const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }] })
    await customFetch('/chat', { method: 'POST', body })

    const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { projectSection?: string }]
    expect(ctx.projectSection).toBeUndefined()
    // Not merely absent from the context — never looked up.
    expect(loadProjectContext).not.toHaveBeenCalled()
  })

  it('does not resolve skill instructions for the built-in agent (it injects them itself)', async () => {
    resetStore()
    const { adapter, fetch: adapterFetch } = buildFakeAdapter(builtInAgent)
    const connectToAgent = mock(async () => adapter)
    const getAllSkills = mock(async () => [])
    hydrateSessionWith('t-builtin-skill', builtInAgent)

    const customFetch = createAgentRoutingFetch('t-builtin-skill', saveMessages, httpClient, getProxyFetch, {
      getAvailableModels: async () => useChatStore.getState().models,
      getChatReasoningEffort: async () => undefined,
      isAgentActive,
      connectToAgent: connectToAgent as never,
      getAllSkills: getAllSkills as never,
      getDb: (() => ({})) as never,
    })

    const body = JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text: '/tell-a-joke' }] }] })
    await customFetch('/chat', { method: 'POST', body })

    const [, ctx] = adapterFetch.mock.calls[0] as unknown as [unknown, { skillInstructions?: string[] }]
    expect(ctx.skillInstructions).toBeUndefined()
    expect(getAllSkills).not.toHaveBeenCalled()
  })
})
