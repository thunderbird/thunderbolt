/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getClock } from '@/testing-library'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { tool } from 'ai'
import { z } from 'zod'
import type { PreparedAiRequestConfig, prepareAiRequestConfig } from '@/ai/fetch'
import { builtInAgent } from '@/defaults/agents'
import { defaultModelProfileOpus55 } from '@/defaults/model-profiles'
import { createClient } from '@/lib/http'
import type { Model, ModelProfile, ThunderboltUIMessage, UIMessageMetadata } from '@/types'
import type { AgentAdapterContext } from '@/types/acp'
import type { CompactionStatus } from '@shared/agent-core'
import { createBuiltInAdapter } from './built-in-adapter'
import { createChatInstance } from '@/chats/chat-instance'
import { createMockChatInstance, createMockChatThread, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import type { CompactionCheckpoint } from '@shared/agent-core'
import { NothingToCompactError } from '@shared/agent-core/compaction-errors'
import { stoppedReplyMarker } from '@shared/agent-core/stopped-reply'

afterEach(resetStore)

type RequestBody = {
  reasoning_effort?: string
  messages: Array<{ role: string; content: unknown; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>
}

/** Identify Pi's separate summary request in the fake provider. */
const isSummary = (request: RequestBody) =>
  JSON.stringify(request.messages[0]).includes('context summarization assistant')

/** Script just the provider's HTTP responses; everything from the adapter through Pi runs for real. */
const fixture = (
  options: {
    profile?: ModelProfile
    toolSteps?: number
    toolTokens?: number
    toolOutput?: string
    beforeResponse?: (request: RequestBody, init?: RequestInit) => Promise<void>
  } = {},
) => {
  const requests: RequestBody[] = []
  const providerRequests: RequestBody[] = []
  const status: CompactionStatus[] = []
  const model = {
    id: 'compaction-test',
    enabled: 1,
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'test',
    toolUsage: 1,
    contextWindow: 20_000,
    isConfidential: 0,
  } as Model
  const config: PreparedAiRequestConfig = {
    model,
    profile: options.profile ?? null,
    supportsTools: true,
    sourceCollector: [],
    mcpToolsMetadata: undefined,
    connectionToolNames: new Set<string>(),
    skills: [],
    stableSystemPrompt: 'Help finish the task.',
    volatileSystemPrompt: 'Today.',
    toolset: {
      lookup: tool({
        description: 'Look up detail',
        inputSchema: z.object({}),
        execute: async () => options.toolOutput ?? 'Tool evidence. '.repeat(800),
      }),
    },
  }
  const prepareConfig = mock<typeof prepareAiRequestConfig>(async () => ({ ...config, model: context.selectedModel }))
  const adapter = () => createBuiltInAdapter(builtInAgent, { prepareConfig })
  const context: AgentAdapterContext = {
    threadId: crypto.randomUUID(),
    chatThread: null,
    acpSessionId: null,
    saveMessages: async () => {},
    selectedModel: model,
    mcpClients: [],
    reconnectClient: async () => null,
    httpClient: createClient({ prefixUrl: 'https://backend.test' }),
    onAcpSessionId: async () => {},
    requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }),
    onCompactionStatus: (value) => status.push(value),
    getProxyFetch: () =>
      Object.assign(
        async (_input: unknown, init?: RequestInit) => {
          const request = JSON.parse(String(init?.body)) as RequestBody
          requests.push(request)
          const summary = isSummary(request)
          if (!summary) {
            providerRequests.push(request)
          }
          await options.beforeResponse?.(request, init)
          const callTool = !summary && providerRequests.length <= (options.toolSteps ?? 0)
          const delta = callTool
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: `lookup-${providerRequests.length}`,
                    type: 'function',
                    function: { name: 'lookup', arguments: '{}' },
                  },
                ],
              }
            : { role: 'assistant', content: summary ? '## Goal\nCondensed previous task.' : 'Finished the task.' }
          const event = (delta: unknown, finish_reason: string | null) =>
            `data: ${JSON.stringify({
              id: 'completion',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'gpt-test',
              choices: [{ index: 0, delta, finish_reason }],
              ...(finish_reason
                ? {
                    usage: {
                      prompt_tokens: callTool ? (options.toolTokens ?? 16_500) : 120,
                      completion_tokens: 10,
                      total_tokens: callTool ? (options.toolTokens ?? 16_500) + 10 : 130,
                    },
                  }
                : {}),
            })}\n\n`
          return new Response(event(delta, null) + event({}, callTool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          })
        },
        { preconnect: async () => false },
      ),
  }
  return { adapter, context, requests, providerRequests, status, config, prepareConfig }
}

/** About 2,400 tokens: enough history to clear the 2,000-token floor for a manual compaction. */
const filler = 'Project detail. '.repeat(600)

const user = (text: string): ThunderboltUIMessage => ({
  id: crypto.randomUUID(),
  role: 'user',
  parts: [{ type: 'text', text }],
})
const assistant = (text: string): ThunderboltUIMessage => ({
  id: crypto.randomUUID(),
  role: 'assistant',
  parts: [{ type: 'text', text }],
})
const body = (messages: ThunderboltUIMessage[]): RequestInit => ({ body: JSON.stringify({ messages }) })

/** Read metadata emitted at the actual SSE boundary, as the chat transport does. */
const metadata = async (response: Response): Promise<UIMessageMetadata> => {
  const chunks = (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)))
  expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([])
  return Object.assign(
    {},
    ...chunks.filter((chunk) => chunk.type === 'message-metadata').map((chunk) => chunk.messageMetadata),
  )
}

describe('built-in compaction integration', () => {
  it('lets an explicit chat effort override the inherited profile and restores it on Default', async () => {
    const f = fixture({
      profile: {
        ...defaultModelProfileOpus55,
        modelId: 'compaction-test',
        providerOptions: { thinking: { type: 'adaptive' }, effort: 'high' },
      },
    })
    const adapter = f.adapter()
    const first = user('Use the profile effort')
    try {
      await metadata(await adapter.fetch(body([first]), f.context))
      expect(f.providerRequests.at(-1)?.reasoning_effort).toBe('high')
      f.context.reasoningEffort = 'low'
      const next = user('Use less reasoning')
      await metadata(await adapter.fetch(body([first, assistant('Done'), next]), f.context))
      expect(f.providerRequests.at(-1)?.reasoning_effort).toBe('low')
      f.context.reasoningEffort = undefined
      await metadata(
        await adapter.fetch(body([first, assistant('Done'), next, assistant('Done'), user('Use default')]), f.context),
      )
      expect(f.providerRequests.at(-1)?.reasoning_effort).toBe('high')
    } finally {
      adapter.disconnect()
    }
  })

  it('keeps approval ownership identical for sends and explicit compaction', async () => {
    const f = fixture()
    const adapter = f.adapter()
    const first = user(`Remember the app task. ${filler}`)
    try {
      await metadata(await adapter.fetch(body([first]), f.context))
      await adapter.compact!(body([first, assistant('Done')]), f.context)
      expect(f.prepareConfig).toHaveBeenCalledTimes(2)
      expect(f.prepareConfig.mock.calls.every(([request]) => request.toolApprovalHandled === true)).toBe(true)
    } finally {
      adapter.disconnect()
    }
  })

  it('changes effort after compaction, preserves the checkpoint, and restores Default', async () => {
    const f = fixture()
    const adapter = f.adapter()
    const first = user(`Remember the original task. ${filler}`)
    try {
      await metadata(await adapter.fetch(body([first]), f.context))
      const checkpoint = await adapter.compact!(body([first, assistant('Done')]), f.context)
      const compacted: ThunderboltUIMessage = { ...assistant('Done'), metadata: { contextCompaction: checkpoint } }
      f.context.reasoningEffort = 'high'
      const next = user('Continue at high effort')
      await metadata(await adapter.fetch(body([first, compacted, next]), f.context))
      expect(f.providerRequests.at(-1)?.reasoning_effort).toBe('high')
      expect(JSON.stringify(f.providerRequests.at(-1)?.messages)).toContain('Condensed previous task')
      f.context.reasoningEffort = undefined
      await metadata(
        await adapter.fetch(body([first, compacted, next, assistant('Done'), user('Use default')]), f.context),
      )
      expect(f.providerRequests.at(-1)?.reasoning_effort).toBeUndefined()
      expect(JSON.stringify(f.providerRequests.at(-1)?.messages)).toContain('Condensed previous task')
    } finally {
      adapter.disconnect()
    }
  })

  it.each(['earlier', 'current'] as const)(
    'allows cancelling the wait for a stopped run before compacting the %s transcript',
    async (boundary) => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const f = fixture({
        beforeResponse: async (request) => {
          if (!isSummary(request) && f.providerRequests.length === 2) {
            entered.resolve()
            // Model/tool teardown can outlive the UI's Stop action.
            await release.promise
            throw new DOMException('Stopped', 'AbortError')
          }
        },
      })
      const adapter = f.adapter()
      const first = user(`Original task. ${filler}`)
      const completed = [first, assistant('Finished the task.')]
      const pending = user('Unanswered request')
      const controller = new AbortController()
      try {
        await metadata(await adapter.fetch(body([first]), f.context))
        const response = await adapter.fetch({ ...body([...completed, pending]), signal: controller.signal }, f.context)
        const result = metadata(response)
        await entered.promise
        controller.abort()
        await result
        const messages =
          boundary === 'earlier'
            ? completed
            : [
                ...completed,
                pending,
                { ...assistant(''), parts: [{ type: 'reasoning' as const, text: 'Partial reasoning' }] },
              ]
        const compactionController = new AbortController()
        const cancelled = Promise.allSettled([
          adapter.compact!({ ...body(messages), signal: compactionController.signal }, f.context),
        ])
        await getClock().tickAsync(0)
        expect(f.requests.filter(isSummary)).toHaveLength(0)
        compactionController.abort()
        expect(await cancelled).toEqual([
          { status: 'rejected', reason: expect.objectContaining({ name: 'AbortError' }) },
        ])
        const compacted = Promise.allSettled([adapter.compact!(body(messages), f.context)])
        await getClock().tickAsync(0)
        expect(f.requests.filter(isSummary)).toHaveLength(0)
        release.resolve()
        expect(await compacted).toEqual([expect.objectContaining({ status: 'fulfilled' })])
        expect(f.requests.filter(isSummary)).toHaveLength(1)
        const summaryInput = JSON.stringify(f.requests.filter(isSummary))
        if (boundary === 'current') {
          expect(summaryInput).toContain('Unanswered request')
          expect(summaryInput).toContain(stoppedReplyMarker)
        } else {
          expect(summaryInput).not.toContain('Unanswered request')
        }
      } finally {
        release.resolve()
        adapter.disconnect()
      }
    },
  )

  it('answers a manual compaction of a short chat with the error the UI recognizes', async () => {
    const f = fixture()
    const adapter = f.adapter()
    const first = user('Short task')
    try {
      await metadata(await adapter.fetch(body([first]), f.context))
      const compacting = adapter.compact!(body([first, assistant('Finished the task.')]), f.context)
      await expect(compacting).rejects.toBeInstanceOf(NothingToCompactError)
      expect(f.requests.filter(isSummary)).toEqual([])
      expect(f.status).not.toContain('compacting')
    } finally {
      adapter.disconnect()
    }
  })

  it.each(['manual', 'send'] as const)('includes intervening agent turns before %s compaction', async (mode) => {
    const f = fixture()
    const adapter = f.adapter()
    const first = user(`Original built-in task. ${filler}`)
    try {
      await metadata(await adapter.fetch(body([first]), f.context))
      const messages = [
        first,
        assistant('Finished the task.'),
        user('Other agent learned the code is 24680'),
        assistant('Confirmed'),
      ]
      if (mode === 'manual') {
        await adapter.compact!(body(messages), f.context)
        expect(JSON.stringify(f.requests.filter(isSummary))).toContain('Other agent learned the code is 24680')
      } else {
        await metadata(await adapter.fetch(body([...messages, user('Continue')]), f.context))
        expect(JSON.stringify(f.providerRequests.at(-1))).toContain('Other agent learned the code is 24680')
      }
    } finally {
      adapter.disconnect()
    }
  })

  it.each([false, true])('keeps live tool evidence with an unchanged transcript (checkpoint: %s)', async (restored) => {
    const f = fixture({ toolSteps: 1, toolTokens: 120, toolOutput: 'Unique live tool evidence' })
    const adapter = f.adapter()
    const first = user(`Look up the detail. ${filler}`)
    const history: ThunderboltUIMessage[] = restored
      ? [
          {
            ...assistant('Previous task'),
            metadata: {
              contextCompaction: {
                version: 1,
                summary: 'Previous saved summary',
                tokensBefore: 100,
                contextTokens: 20,
                retainedTail: [],
              },
            },
          },
        ]
      : []
    try {
      await metadata(await adapter.fetch(body([...history, first]), f.context))
      await adapter.compact!(body([...history, first, assistant('Finished the task.')]), f.context)
      expect(JSON.stringify(f.requests.filter(isSummary))).toContain('Unique live tool evidence')
    } finally {
      adapter.disconnect()
    }
  })

  it.each([
    ['added', 'send'],
    ['replaced', 'send'],
    ['removed', 'send'],
    ['added', 'compact'],
    ['replaced', 'compact'],
    ['removed', 'compact'],
  ] as const)('reloads a checkpoint %s by another device before %s', async (change, operation) => {
    const f = fixture()
    const adapter = f.adapter()
    const checkpoint: CompactionCheckpoint = {
      version: 1,
      summary: 'Original saved summary',
      tokensBefore: 100,
      contextTokens: 20,
      retainedTail: [],
    }
    const boundary = assistant('Earlier answer')
    boundary.metadata = change === 'added' ? undefined : { contextCompaction: checkpoint }
    const messages = [user('Original uncompacted fact'), boundary, user(`Current task. ${filler}`)]
    try {
      await metadata(await adapter.fetch(body(messages), f.context))
      boundary.metadata =
        change === 'removed'
          ? undefined
          : { contextCompaction: { ...checkpoint, summary: 'Summary updated on another device' } }
      const completed = [...messages, assistant('Finished the task.')]
      if (operation === 'compact') {
        await adapter.compact!(body(completed), f.context)
      } else {
        await metadata(await adapter.fetch(body([...completed, user('Continue')]), f.context))
      }
      const request = JSON.stringify(f.requests.at(-1))
      expect(request).not.toContain('Original saved summary')
      if (change === 'removed') {
        expect(request).toContain('Original uncompacted fact')
      } else {
        expect(request).toContain('Summary updated on another device')
        expect(request).not.toContain('Original uncompacted fact')
      }
    } finally {
      adapter.disconnect()
    }
  })

  it.each([false, true])(
    'restores the summary on Retry after an unanswered turn (empty assistant: %s)',
    async (hasStub) => {
      const f = fixture()
      const adapter = f.adapter()
      const messages = [
        user('Old context'),
        assistant(`Old answer. ${filler}`),
        user('Retry this exact request'),
        ...(hasStub ? [{ ...assistant(''), parts: [{ type: 'step-start' as const }] }] : []),
      ]
      const instance = createChatInstance(
        f.context.threadId,
        messages,
        async () => {},
        f.context.httpClient,
        f.context.getProxyFetch,
        {
          getAvailableModels: async () => [f.context.selectedModel],
          getChatReasoningEffort: async () => undefined,
          getOrConnectAdapter: async () => adapter,
          createChat: () => createMockChatInstance(messages),
          trackEvent: () => {},
        },
      )
      hydrateStore({
        id: f.context.threadId,
        chatInstance: instance,
        chatThread: createMockChatThread(),
        models: [f.context.selectedModel],
        selectedModel: f.context.selectedModel,
        triggerData: null,
      })
      try {
        await instance.compactContext('Preserve decisions')
        expect(instance.messages[1].metadata?.contextCompaction).toBeDefined()
        expect(instance.messages[2]).toBe(messages[2])
        expect(JSON.stringify(f.requests.filter(isSummary))).not.toContain('Retry this exact request')
        f.context.regenerationRevision = 1
        await metadata(await adapter.fetch(body(instance.messages), f.context))
        const request = JSON.stringify(f.providerRequests.at(-1))
        expect(request).toContain('Condensed previous task')
        expect(request.match(/Retry this exact request/g)).toHaveLength(1)
        expect(request).not.toContain('Old context')
        expect(f.requests.filter(isSummary)).toHaveLength(1)
      } finally {
        adapter.disconnect()
      }
    },
  )

  it.each(['retry', 'send'] as const)('uses durable history after a failed manual save, then %s', async (next) => {
    const f = fixture()
    const adapter = f.adapter()
    const messages = [user(`Original fact. ${filler}`), assistant('Original answer')]
    const save = mock(async (): Promise<void> => {
      throw new Error('disk full')
    })
    const instance = createChatInstance(
      f.context.threadId,
      messages,
      save,
      f.context.httpClient,
      f.context.getProxyFetch,
      {
        getAvailableModels: async () => [f.context.selectedModel],
        getChatReasoningEffort: async () => undefined,
        getOrConnectAdapter: async () => adapter,
        createChat: () => createMockChatInstance(messages),
        trackEvent: () => {},
      },
    )
    hydrateStore({
      id: f.context.threadId,
      chatInstance: instance,
      chatThread: createMockChatThread(),
      models: [f.context.selectedModel],
      selectedModel: f.context.selectedModel,
      triggerData: null,
    })
    try {
      await expect(instance.compactContext()).rejects.toThrow('disk full')
      expect(instance.messages.at(-1)?.metadata?.contextCompaction).toBeUndefined()
      if (next === 'retry') {
        save.mockImplementation(async () => {})
        await instance.compactContext()
        expect(instance.messages.at(-1)?.metadata?.contextCompaction?.summary).toContain('Condensed previous task')
        expect(f.requests.filter(isSummary)).toHaveLength(2)
      } else {
        await metadata(await adapter.fetch(body([...instance.messages, user('Continue')]), f.context))
        expect(JSON.stringify(f.requests.at(-1))).toContain('Original fact')
        expect(JSON.stringify(f.requests.at(-1))).not.toContain('Condensed previous task')
      }
    } finally {
      adapter.disconnect()
    }
  })

  it('rebuilds from saved history when Stop closes the stream before an automatic checkpoint is published', async () => {
    const entered = Promise.withResolvers<void>()
    const f = fixture({
      beforeResponse: async (request, init) => {
        if (isSummary(request) || f.providerRequests.length > 1) {
          return
        }
        entered.resolve()
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        })
      },
    })
    const adapter = f.adapter()
    const messages = [user('Long context. '.repeat(5_000)), assistant('Prior answer'), user('Continue')]
    const controller = new AbortController()
    try {
      const response = await adapter.fetch({ ...body(messages), signal: controller.signal }, f.context)
      const result = metadata(response)
      await entered.promise
      expect(f.status).toContain('compacted')
      controller.abort()
      expect((await result).contextCompaction).toBeUndefined()
      const next = await metadata(
        await adapter.fetch(body([...messages, assistant('Stopped'), user('Go on')]), f.context),
      )
      expect(next.contextCompaction?.summary).toContain('Condensed previous task')
      expect(f.status.filter((status) => status === 'compacted')).toHaveLength(2)
    } finally {
      adapter.disconnect()
    }
  })

  it('keeps the compacted context through multiple subsequent tool requests', async () => {
    const f = fixture({ toolSteps: 2, toolTokens: 120 })
    const adapter = f.adapter()
    try {
      await metadata(
        await adapter.fetch(
          body([user('Long context. '.repeat(5_000)), assistant('Prior answer'), user('Look up both details')]),
          f.context,
        ),
      )
      expect(f.providerRequests).toHaveLength(3)
      for (const request of f.providerRequests) {
        expect(JSON.stringify(request)).toContain('Condensed previous task')
        expect(JSON.stringify(request)).not.toContain('Long context.')
      }
      const last = f.providerRequests[2].messages
      expect(last.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? [])).toEqual([
        'lookup-1',
        'lookup-2',
      ])
      expect(last.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual([
        'lookup-1',
        'lookup-2',
      ])
    } finally {
      adapter.disconnect()
    }
  })

  it.each(['manual', 'automatic'] as const)(
    'preserves historical Mini App evidence in %s summary requests',
    async (mode) => {
      const f = fixture()
      const call = {
        ...fauxAssistantMessage(''),
        content: [{ type: 'toolCall' as const, id: 'old-view', name: 'get_app_context', arguments: {} }],
      }
      const checkpoint: CompactionCheckpoint = {
        version: 1,
        summary: 'Earlier task',
        tokensBefore: 100,
        contextTokens: 100,
        retainedTail: [
          { role: 'user', content: 'Read the old screen', timestamp: 1 },
          call,
          {
            role: 'toolResult',
            toolCallId: 'old-view',
            toolName: 'get_app_context',
            content: [{ type: 'text', text: 'HISTORICAL_PAGE_EVIDENCE' }],
            isError: false,
            timestamp: 2,
          },
          { role: 'user', content: 'Later detail. '.repeat(5_000), timestamp: 3 },
          fauxAssistantMessage('Done.'),
        ],
      }
      const transcript: ThunderboltUIMessage[] = [
        user('Earlier task'),
        {
          ...assistant('Prior answer'),
          parts: [
            {
              type: 'tool-get_app_context',
              toolCallId: 'old-view',
              state: 'output-available',
              input: {},
              output: 'HISTORICAL_PAGE_EVIDENCE',
            },
          ],
          metadata: { contextCompaction: checkpoint, embeddedSurface: 'mini-app' },
        },
      ]
      const adapter = f.adapter()
      try {
        const saved =
          mode === 'manual'
            ? await adapter.compact!(body(transcript), f.context)
            : (await metadata(await adapter.fetch(body([...transcript, user('Continue')]), f.context)))
                .contextCompaction
        const summaries = f.requests.filter(isSummary)
        expect(summaries.length).toBeGreaterThan(0)
        expect(JSON.stringify(summaries)).toContain('HISTORICAL_PAGE_EVIDENCE')
        expect(JSON.stringify(summaries)).not.toContain('Superseded')
        expect(JSON.stringify(saved)).not.toContain('HISTORICAL_PAGE_EVIDENCE')
      } finally {
        adapter.disconnect()
      }
    },
  )

  it('compacts a reloaded chat manually and restores its checkpoint on another adapter and model', async () => {
    const f = fixture()
    const transcript = [
      user('Old detail. '.repeat(4_000)),
      assistant('Old answer. '.repeat(1_000)),
      user('Recent question'),
      assistant('Recent answer'),
    ]
    const first = f.adapter()
    const checkpoint = await first.compact!(body(transcript), f.context, 'Preserve the decisions')
    expect(JSON.stringify(f.requests)).toContain('Preserve the decisions')
    expect(checkpoint.contextTokens).toBeLessThan(checkpoint.tokensBefore)
    transcript[3] = { ...transcript[3], metadata: { contextCompaction: JSON.parse(JSON.stringify(checkpoint)) } }
    f.context.selectedModel = { ...f.context.selectedModel, model: 'another-model' }
    const second = f.adapter()
    const result = await metadata(await second.fetch(body([...transcript, user('Continue')]), f.context))
    expect(JSON.stringify(f.requests.at(-1))).toContain('Condensed previous task')
    expect(JSON.stringify(f.requests.at(-1))).not.toContain('Old detail.')
    expect(result.contextCompaction).toBeUndefined()
    expect(result.contextTokens).toBeUndefined()
    expect(result.usage?.totalTokens).toBe(130)
    first.disconnect()
    second.disconnect()
  })

  it('automatically compacts before a request and emits a durable checkpoint in the assistant metadata', async () => {
    const f = fixture()
    const adapter = f.adapter()
    const result = await metadata(
      await adapter.fetch(
        body([user('Long context. '.repeat(5_000)), assistant('Prior answer'), user('Next task')]),
        f.context,
      ),
    )
    expect(f.status).toEqual(['compacting', 'compacted'])
    expect(result.contextCompaction?.summary).toContain('Condensed previous task')
    expect(result.contextCompaction?.retainedTail.at(-1)?.role).toBe('assistant')
    expect(JSON.stringify(f.requests.at(-1))).not.toContain('Long context.')
    expect(JSON.stringify(f.requests.at(-1))).toContain('Next task')
    adapter.disconnect()
  })

  it('compacts between tool steps without orphaning a tool result or losing the final checkpoint', async () => {
    const f = fixture({ toolSteps: 1, toolOutput: 'Tool evidence. '.repeat(100) })
    const adapter = f.adapter()
    const result = await metadata(
      await adapter.fetch(
        body([
          user('Earlier task'),
          assistant('Earlier detail. '.repeat(1_000)),
          user('Look up the detail and finish'),
        ]),
        f.context,
      ),
    )
    expect(f.status).toEqual(['compacting', 'compacted'])
    expect(f.requests.length).toBeGreaterThanOrEqual(3)
    const finalMessages = f.requests.at(-1)!.messages
    const callIds = finalMessages.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? [])
    const resultIds = finalMessages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)
    expect(callIds).toEqual(['lookup-1'])
    expect(resultIds).toEqual(callIds)
    expect(result.contextCompaction?.retainedTail.at(-1)?.role).toBe('assistant')
    expect(result.contextTokens).toBe(130)
    adapter.disconnect()
  })
})
