/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, spyOn } from 'bun:test'
import {
  parseMemoryCompaction,
  compactMemories,
  buildCompactionModel,
  compactionReasoningEffort,
  validateMemoryCompactionInput,
  MemoryCompactionError,
} from './compact'
import { canCompactMemories, maxMemoryBytes, maxMemoryCompactionInputBytes } from './limits'
import { buildMemoryCompactionPrompt, buildMemoryCompactionRetryPrompt } from './instructions'
import { effectiveMemoryBytes } from './context'
import * as agentCore from '@shared/agent-core'
import type { PiModelDescriptor } from '@shared/agent-core'
import { parseTinfoilReasoningCatalog } from '@shared/reasoning-effort-catalog'
import {
  noReasoningEffort,
  openRouterReasoningCapabilities,
  type ReasoningCapabilities,
} from '@shared/reasoning-effort'
import { managedAnthropicCatalog } from '@/ai/managed-model-id'
import { loadReasoningCapabilities } from '@/ai/reasoning-effort'
import * as builtInAdapter from '@/acp/built-in-adapter'
import type { Model } from '@/types'
import { createMockModel } from '@/test-utils/chat-store-mocks'
import { mockProxyFetch } from '@/test-utils/proxy-fetch'
import { getClock } from '@/testing-library'

/** A model read the way the settings page reads one, with no profile. */
const loadModel = (model: Model) => async () => ({ model, profile: null })

describe('memory document compaction', () => {
  it.each([
    { reason: 'stop', failure: null },
    { reason: 'end', failure: null },
    { reason: 'eos_token', failure: null },
    { reason: null, failure: null },
    // Only a length stop means the draft was cut off; any other stop is a failed request.
    { reason: 'length', failure: 'incomplete' },
    { reason: 'network_error', failure: 'request' },
    { reason: 'content_filter', failure: 'request' },
  ])('checks keyless loopback proposals with finish reason $reason', async ({ reason, failure }) => {
    const url = 'http://localhost:11434/v1'
    const content = 'I prefer receiving short and concise answers.'
    const shorter = 'I prefer concise answers.'
    const request = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        choices: [
          { message: { role: 'assistant', content: `<think>Shorten it.</think>${shorter}` }, finish_reason: reason },
        ],
      }),
    )
    try {
      const proposal = compactMemories({
        content,
        loadModel: loadModel(createMockModel({ provider: 'custom', apiKey: null, url })),
        getProxyFetch: () => mockProxyFetch,
      })
      if (failure) {
        await expect(proposal).rejects.toMatchObject({ reason: failure })
      } else {
        expect(await proposal).toBe(shorter)
      }
      expect(request.mock.calls[0]?.[0]).toBe(`${url}/chat/completions`)
      expect(new Headers(request.mock.calls[0]?.[1]?.headers).has('Authorization')).toBe(false)
      // An explicit cap: local servers otherwise apply their own (MLX-LM: 512 tokens) and cut the rewrite off.
      const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body))
      expect(body.max_tokens).toBe(8192)
      expect(body.reasoning_effort).toBeUndefined()
    } finally {
      request.mockRestore()
    }
  })

  it('accepts shorter freeform text and preserves multiline structure', () => {
    expect(
      parseMemoryCompaction(
        ' Preferences:\n- Concise answers.\n- TypeScript. ',
        'The user prefers receiving concise and short answers.\nThe user prefers TypeScript examples.',
      ),
    ).toBe('Preferences:\n- Concise answers.\n- TypeScript.')
  })

  it('reports an empty reply as an unfinished rewrite', () => {
    for (const text of ['', '   ']) {
      expect(() => parseMemoryCompaction(text, 'Original.')).toThrow(new MemoryCompactionError('incomplete'))
    }
  })

  it('identifies unchanged and larger proposals so the UI can explain that shortening was not possible', () => {
    for (const text of ['Original.', 'A longer replacement document.']) {
      expect(() => parseMemoryCompaction(text, 'Original.')).toThrow(new MemoryCompactionError('notShorter'))
    }
  })

  it('enforces the stored UTF-8 byte limit even when the input is larger', () => {
    expect(() => parseMemoryCompaction('🙂'.repeat(1537), 'x'.repeat(9000))).toThrow(
      new MemoryCompactionError('tooLong'),
    )
    expect(parseMemoryCompaction('x'.repeat(6144), 'x'.repeat(9000))).toHaveLength(6144)
  })

  it('reports an oversized original returned unchanged as not shorter rather than too long', () => {
    expect(() => parseMemoryCompaction('x'.repeat(9000), 'x'.repeat(9000))).toThrow(
      new MemoryCompactionError('notShorter'),
    )
  })

  const loopbackReply = (content: string, finishReason = 'stop') =>
    Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }] })
  const compactLoopback = (content: string, timeoutMs?: number) =>
    compactMemories({
      content,
      loadModel: loadModel(createMockModel({ provider: 'custom', apiKey: null, url: 'http://localhost:11434/v1' })),
      getProxyFetch: () => mockProxyFetch,
      timeoutMs,
    })

  it.each([
    { name: 'fits after the first pass', replies: ['y'.repeat(4000)], result: 'y'.repeat(4000), calls: 1 },
    {
      name: 'fits after a second pass',
      replies: ['y'.repeat(7000), 'z'.repeat(4000)],
      result: 'z'.repeat(4000),
      calls: 2,
    },
    {
      // Fewer raw bytes than the fitting second draft, but escaping puts it over the limit.
      name: 'fits only after a second pass whose draft has more raw bytes than the first',
      replies: ['<'.repeat(1500), 'z'.repeat(2300)],
      result: 'z'.repeat(2300),
      calls: 2,
    },
    {
      name: 'fits after a third pass',
      replies: ['y'.repeat(8000), 'z'.repeat(7000), 'w'.repeat(4000)],
      result: 'w'.repeat(4000),
      calls: 3,
    },
  ])('compacts an oversized memory when it $name', async ({ replies, result, calls }) => {
    const request = spyOn(globalThis, 'fetch')
    for (const reply of replies) {
      request.mockResolvedValueOnce(loopbackReply(reply))
    }
    try {
      expect(await compactLoopback('x'.repeat(9000))).toBe(result)
      expect(request).toHaveBeenCalledTimes(calls)
      const first = JSON.parse(String(request.mock.calls[0]?.[1]?.body))
      expect(first.messages[0].content).toBe(buildMemoryCompactionPrompt(effectiveMemoryBytes('x'.repeat(9000))))
      // Each retry pass rewrites the previous draft, told that draft's own size.
      for (const [index, draft] of replies.slice(0, -1).entries()) {
        const draftBytes = effectiveMemoryBytes(draft)
        const retry = JSON.parse(String(request.mock.calls[index + 1]?.[1]?.body))
        expect(retry.messages.at(-1).content).toBe(draft)
        expect(retry.messages[0].content).toBe(buildMemoryCompactionRetryPrompt(draftBytes))
        expect(retry.messages[0].content).toContain(`The draft measures ${draftBytes} bytes against the memory limit`)
        expect(retry.messages[0].content).toContain(`at least ${draftBytes - maxMemoryBytes} bytes must go`)
      }
    } finally {
      request.mockRestore()
    }
  })

  it('stops after the last retry pass and reports a rewrite that is still too long', async () => {
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(loopbackReply('y'.repeat(8000)))
      .mockResolvedValueOnce(loopbackReply('z'.repeat(7500)))
      .mockResolvedValueOnce(loopbackReply('w'.repeat(7000)))
      .mockResolvedValueOnce(loopbackReply('v'.repeat(4000)))
    try {
      await expect(compactLoopback('x'.repeat(9000))).rejects.toMatchObject({ reason: 'tooLong' })
      expect(request).toHaveBeenCalledTimes(3)
    } finally {
      request.mockRestore()
    }
  })

  it('stops at a retry draft that is no shorter than the original', async () => {
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(loopbackReply('y'.repeat(8000)))
      .mockResolvedValueOnce(loopbackReply('z'.repeat(9500)))
    try {
      await expect(compactLoopback('x'.repeat(9000))).rejects.toMatchObject({ reason: 'notShorter' })
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      request.mockRestore()
    }
  })

  it('judges a retry draft against the original, not against the previous draft', async () => {
    // Longer than the first draft but shorter than the original: still too long, so it gets another pass.
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(loopbackReply('y'.repeat(8000)))
      .mockResolvedValueOnce(loopbackReply('z'.repeat(8500)))
      .mockResolvedValueOnce(loopbackReply('w'.repeat(4000)))
    try {
      expect(await compactLoopback('x'.repeat(9000))).toBe('w'.repeat(4000))
      expect(request).toHaveBeenCalledTimes(3)
    } finally {
      request.mockRestore()
    }
  })

  it('does not ask for a second pass when the first draft is not shorter', async () => {
    const request = spyOn(globalThis, 'fetch').mockResolvedValueOnce(loopbackReply('y'.repeat(9000)))
    try {
      await expect(compactLoopback('x'.repeat(9000))).rejects.toMatchObject({ reason: 'notShorter' })
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      request.mockRestore()
    }
  })

  /**
   * A loopback server that answers each request `delayMs` of fake time after it arrives, unless the request is
   * aborted first. `arrived[n]` settles when request n reaches it, so a test ticks only once it is in flight.
   */
  const slowLoopback = (delayMs: number, replies: string[]) => {
    const arrived = replies.map(() => Promise.withResolvers<void>())
    const waiting = [...arrived]
    const request = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const reply = replies.shift() ?? ''
            const timer = setTimeout(() => resolve(loopbackReply(reply)), delayMs)
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(init.signal?.reason)
            })
            waiting.shift()?.resolve()
          }),
        { preconnect: globalThis.fetch.preconnect },
      ),
    )
    return { request, arrived: arrived.map(({ promise }) => promise) }
  }

  /** The rejection of a pending run. Bun's `expect(promise).rejects` waits on the promise, which would block the
   *  fake clock from ever reaching the deadline. */
  const settled = async (run: Promise<string>) => {
    try {
      return await run
    } catch (error) {
      return error
    }
  }

  it('reports a pass that runs past its deadline as a timeout', async () => {
    const { request, arrived } = slowLoopback(5_000, ['y'.repeat(4000)])
    try {
      const outcome = settled(compactLoopback('x'.repeat(9000), 50))
      await arrived[0]
      await getClock().tickAsync(50)
      expect(await outcome).toMatchObject({ reason: 'timeout' })
      // The deadline and the aborted request leave no timers behind.
      expect(getClock().countTimers()).toBe(0)
    } finally {
      request.mockRestore()
    }
  })

  it.each([
    { step: 'the provider lookup', lookups: 1, read: loadModel(createMockModel()) },
    { step: 'the model read', lookups: 0, read: () => new Promise<never>(() => {}) },
  ])('ends the pass at its deadline even when $step never settles', async ({ lookups, read }) => {
    const lookup = spyOn(builtInAdapter, 'resolvePiModel').mockImplementation(() => new Promise(() => {}))
    try {
      const outcome = settled(
        compactMemories({
          content: 'x'.repeat(9000),
          loadModel: read,
          getProxyFetch: () => mockProxyFetch,
          timeoutMs: 50,
        }),
      )
      await getClock().tickAsync(50)
      expect(await outcome).toMatchObject({ reason: 'timeout' })
      expect(lookup).toHaveBeenCalledTimes(lookups)
    } finally {
      lookup.mockRestore()
    }
  })

  it('gives each retry pass its own deadline instead of what the earlier passes left', async () => {
    // Each pass takes 800 ms: together they exceed the 1,400 ms deadline, each alone does not.
    const { request, arrived } = slowLoopback(800, ['y'.repeat(8000), 'z'.repeat(7000), 'w'.repeat(4000)])
    try {
      const proposal = compactLoopback('x'.repeat(9000), 1_400)
      for (const pass of arrived) {
        await pass
        await getClock().tickAsync(800)
      }
      expect(await proposal).toBe('w'.repeat(4000))
      expect(request).toHaveBeenCalledTimes(3)
      expect(getClock().countTimers()).toBe(0)
    } finally {
      request.mockRestore()
    }
  })

  it.each([
    { path: 'Pi', apiKey: 'rejected-key', status: 401 },
    { path: 'AI SDK', apiKey: null, status: 401 },
    { path: 'AI SDK', apiKey: null, status: 500 },
  ])(
    'reports an HTTP $status on the $path path as a failed request, not as an early stop',
    async ({ apiKey, status }) => {
      const request = spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({ error: { message: 'request refused' } }, { status }),
      )
      try {
        await expect(
          compactMemories({
            content: 'A much longer personal memory document.',
            loadModel: loadModel(createMockModel({ provider: 'custom', apiKey, url: 'http://localhost:11434/v1' })),
            getProxyFetch: () => mockProxyFetch,
          }),
        ).rejects.toMatchObject({ reason: 'request' })
      } finally {
        request.mockRestore()
      }
    },
  )

  it('reports a model whose setup fails, such as a missing API key, as a failed request', async () => {
    const request = spyOn(globalThis, 'fetch')
    try {
      await expect(
        compactMemories({
          content: 'A much longer personal memory document.',
          loadModel: loadModel(createMockModel({ provider: 'openai', apiKey: null })),
          getProxyFetch: () => mockProxyFetch,
        }),
      ).rejects.toMatchObject({ reason: 'request' })
      expect(request).not.toHaveBeenCalled()
    } finally {
      request.mockRestore()
    }
  })

  it('reports a selected model that can no longer be loaded as a failed request', async () => {
    await expect(
      compactMemories({
        content: 'A much longer personal memory document.',
        loadModel: async () => {
          throw new Error('Choose an available model')
        },
        getProxyFetch: () => mockProxyFetch,
      }),
    ).rejects.toMatchObject({ reason: 'request' })
  })

  it('reports an empty reply as an unfinished rewrite', async () => {
    const request = spyOn(globalThis, 'fetch').mockResolvedValueOnce(loopbackReply('  '))
    try {
      await expect(compactLoopback('A much longer personal memory document.')).rejects.toMatchObject({
        reason: 'incomplete',
      })
    } finally {
      request.mockRestore()
    }
  })

  /** The first request body the compaction model sends for a descriptor, at the effort Compact picks. */
  const compactionBody = async (
    describe: (fetch: PiModelDescriptor['fetch']) => PiModelDescriptor,
    capabilities: ReasoningCapabilities,
  ) => {
    const bodies: string[] = []
    const descriptor = describe(async (_input, init) => {
      bodies.push(String(init?.body))
      return Response.json({ error: { message: 'stop here' } }, { status: 400 })
    })
    const { models, model, options } = buildCompactionModel(
      agentCore,
      descriptor,
      compactionReasoningEffort(capabilities),
    )
    const context = {
      systemPrompt: 'Rewrite.',
      messages: [{ role: 'user' as const, content: 'Memory.', timestamp: 0 }],
    }
    await models.streamSimple(model, context, options).result()
    return JSON.parse(bodies[0] ?? '{}')
  }
  /** The capabilities the chat reasoning picker reads for a model. */
  const pickerCapabilities = (model: Partial<Model>) => loadReasoningCapabilities(createMockModel(model))

  it.each([
    {
      name: 'Opus 5.5, which rejects disabled thinking',
      modelId: 'opus-5-5',
      catalog: managedAnthropicCatalog('opus-5-5'),
      model: { provider: 'thunderbolt', vendor: 'anthropic', model: 'opus-5-5' },
    },
    {
      name: 'Fable 5, whose catalog entry has no off level',
      modelId: 'claude-fable-5',
      catalog: {},
      model: { provider: 'anthropic', model: 'claude-fable-5' },
    },
  ] as const)('asks $name for its lowest effort instead of disabled thinking', async ({ modelId, catalog, model }) => {
    const body = await compactionBody(
      (fetch) => ({
        kind: 'anthropic',
        apiKey: 'k',
        fetch,
        modelId,
        baseURL: 'https://cloud.example/v1/chat',
        ...catalog,
      }),
      await pickerCapabilities(model),
    )
    expect(body.thinking.type).toBe('adaptive')
    expect(body.output_config).toEqual({ effort: 'low' })
    expect(body.max_tokens).toBe(16_384)
  })

  it('turns thinking off for an Anthropic model that accepts it', async () => {
    const body = await compactionBody(
      (fetch) => ({ kind: 'anthropic', apiKey: 'k', fetch, modelId: 'claude-opus-4-8' }),
      await pickerCapabilities({ provider: 'anthropic', model: 'claude-opus-4-8' }),
    )
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.output_config).toBeUndefined()
    expect(body.max_tokens).toBe(16_384)
  })

  it('turns thinking off for the confidential DeepSeek model with the effort chat sends for Off', async () => {
    // Tinfoil's catalog row for DeepSeek, as its /v1/models endpoint lists it.
    const capabilities = parseTinfoilReasoningCatalog({
      data: [
        { id: 'deepseek-v4-1-flash', reasoning: true, supported_efforts: ['none', 'low', 'high', 'xhigh', 'max'] },
      ],
    }).get('deepseek-v4-1-flash')
    const body = await compactionBody(
      (fetch) => ({
        kind: 'confidential',
        providerId: 'tinfoil',
        modelId: 'deepseek-v4-1-flash',
        vendor: 'deepseek',
        baseURL: 'https://inference.example/v1',
        apiKey: 'k',
        fetch,
        reasoning: true,
        supportsImages: false,
      }),
      capabilities ?? noReasoningEffort,
    )
    expect(body.reasoning_effort).toBe('none')
    expect(body.chat_template_kwargs?.thinking).toBeUndefined()
    expect(body.max_completion_tokens ?? body.max_tokens).toBe(16_384)
  })

  it.each([
    // The catalog offers medium and xhigh only, so low would be an unsupported value.
    { modelId: 'gpt-5.2-chat-latest', api: undefined, effort: 'medium' },
    { modelId: 'gpt-5.5', api: undefined, effort: 'none' },
    { modelId: 'o3', api: 'openai-responses', effort: 'low' },
  ] as const)('asks OpenAI $modelId for the effort its catalog allows: $effort', async ({ modelId, api, effort }) => {
    const body = await compactionBody(
      (fetch) => ({
        kind: 'openai-compat',
        api,
        providerId: 'openai',
        modelId,
        baseURL: 'https://api.openai.example/v1',
        apiKey: 'k',
        fetch,
        // A profile without reasoning: the effort still reaches the wire, as it does from chat.
        reasoning: false,
        supportsImages: false,
      }),
      await pickerCapabilities({ provider: 'openai', model: modelId }),
    )
    expect(api ? body.reasoning?.effort : body.reasoning_effort).toBe(effort)
    expect(body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens).toBe(8192)
  })

  it('sends no effort to a model without catalog metadata, even when its profile asks for reasoning', async () => {
    const capabilities = await pickerCapabilities({ provider: 'custom', model: 'local-model' })
    const body = await compactionBody(
      (fetch) => ({
        kind: 'openai-compat',
        providerId: 'custom',
        modelId: 'local-model',
        baseURL: 'http://localhost:11434/v1',
        apiKey: 'k',
        fetch,
        reasoning: true,
        supportsImages: false,
      }),
      capabilities,
    )
    expect(capabilities).toEqual(noReasoningEffort)
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.reasoning).toBeUndefined()
  })

  it('sends no reasoning object to an OpenRouter model whose reasoning is mandatory with no efforts', async () => {
    // The OpenRouter catalog row for such a model (for example MiniMax M4) lists no selectable efforts.
    const capabilities = openRouterReasoningCapabilities({ mandatory: true, supported_efforts: [] })
    const body = await compactionBody(
      (fetch) => ({
        kind: 'openai-compat',
        providerId: 'openrouter',
        modelId: 'minimax/minimax-m4',
        baseURL: 'https://router.example/v1',
        apiKey: 'k',
        fetch,
        reasoning: true,
        supportsImages: false,
      }),
      capabilities,
    )
    expect(capabilities).toEqual(noReasoningEffort)
    expect(body.reasoning).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
  })

  type ChunkChoice = {
    index: number
    delta: { role?: 'assistant'; content?: string }
    finish_reason: string | null
  }
  const chunk = (choice: ChunkChoice) =>
    `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [choice] })}`
  /** A streamed Pi-path reply: the text, then the finish reason. */
  const streamedReply = (content: string, finishReason: string) =>
    new Response(
      [
        chunk({ index: 0, delta: { role: 'assistant', content }, finish_reason: null }),
        chunk({ index: 0, delta: {}, finish_reason: finishReason }),
        'data: [DONE]',
        '',
      ].join('\n\n'),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  const compactKeyedLoopback = () =>
    compactMemories({
      content: 'A much longer personal memory document.',
      loadModel: loadModel(
        createMockModel({
          id: crypto.randomUUID(),
          provider: 'custom',
          apiKey: 'local-key',
          url: 'http://localhost:11434/v1',
        }),
      ),
      getProxyFetch: () => mockProxyFetch,
    })

  const mockLoopbackFetch = (content: string, finishReason: string) =>
    spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input)
          if (new URL(url).pathname === '/api/show') {
            return Response.json({ capabilities: ['completion'] })
          }
          expect(new URL(url).pathname).toBe('/v1/chat/completions')
          return streamedReply(content, finishReason)
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    )

  it('sends no reasoning level and caps output at the model limit on the Pi path', async () => {
    const request = mockLoopbackFetch('Short.', 'stop')
    try {
      expect(await compactKeyedLoopback()).toBe('Short.')
      const [discovery, inference] = request.mock.calls
      expect(discovery?.[0]).toBeInstanceOf(Request)
      expect((discovery?.[0] as Request).url).toBe('http://localhost:11434/api/show')
      expect(String(inference?.[0])).toBe('http://localhost:11434/v1/chat/completions')
      const body = JSON.parse(String(inference?.[1]?.body))
      expect(body.max_tokens ?? body.max_completion_tokens).toBe(8192)
      expect(body.reasoning_effort).toBeUndefined()
      expect(body.messages[0].content).toContain('Rewrite the user')
    } finally {
      request.mockRestore()
    }
  })

  it('rejects a Pi-path reply that stopped for a tool call instead of taking its text as the rewrite', async () => {
    const request = mockLoopbackFetch('I will check.', 'tool_calls')
    try {
      await expect(compactKeyedLoopback()).rejects.toMatchObject({ reason: 'request' })
    } finally {
      request.mockRestore()
    }
  })

  it('compacts without an effort, as chat falls back, when the capability catalog cannot load', async () => {
    const catalog = spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const bodies: string[] = []
    const lookup = spyOn(builtInAdapter, 'resolvePiModel').mockResolvedValue({
      thinkingLevel: 'medium',
      descriptor: {
        kind: 'openai-compat',
        providerId: 'openrouter',
        modelId: 'deepseek/deepseek-v4-flash',
        baseURL: 'https://router.example/v1',
        apiKey: 'k',
        reasoning: true,
        supportsImages: false,
        fetch: async (_input, init) => {
          bodies.push(String(init?.body))
          return streamedReply('Short.', 'stop')
        },
      },
    })
    try {
      const proposal = await compactMemories({
        content: 'A much longer personal memory document.',
        loadModel: loadModel(createMockModel({ provider: 'openrouter', model: 'deepseek/deepseek-v4-flash' })),
        getProxyFetch: () => mockProxyFetch,
      })
      expect(proposal).toBe('Short.')
      // The catalog request was made and failed; it did not come from a cache.
      expect(catalog).toHaveBeenCalled()
      expect(warn).toHaveBeenCalled()
      const body = JSON.parse(bodies[0] ?? '{}')
      expect(body.reasoning_effort).toBeUndefined()
      // Off ("none") would be rejected by a model whose reasoning is mandatory, so nothing is sent.
      expect(body.reasoning).toBeUndefined()
    } finally {
      lookup.mockRestore()
      warn.mockRestore()
      catalog.mockRestore()
    }
  })

  it('allows bounded imported overflow but caps input before inference', async () => {
    expect(canCompactMemories('x'.repeat(maxMemoryCompactionInputBytes))).toBe(true)
    expect(canCompactMemories('x'.repeat(maxMemoryCompactionInputBytes + 1))).toBe(false)
    expect(canCompactMemories(' \n')).toBe(false)
    expect(() => validateMemoryCompactionInput('x'.repeat(9000))).not.toThrow()
    await expect(
      compactMemories({
        content: '🙂'.repeat(7000),
        loadModel: loadModel(createMockModel()),
        getProxyFetch: () => mockProxyFetch,
      }),
    ).rejects.toThrow('24 KiB')
  })

  it('honors cancellation before loading the model runtime or starting inference', async () => {
    await expect(
      compactMemories({
        content: 'A personal document.',
        loadModel: loadModel(createMockModel()),
        getProxyFetch: () => {
          throw new Error('Must not access transport')
        },
        signal: AbortSignal.abort(new Error('Cancelled')),
      }),
    ).rejects.toThrow('Cancelled')
  })
})
