/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user } from '@/db/auth-schema'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import type { ConsoleSpies } from '@/test-utils/console-spies'
import { setupConsoleSpy } from '@/test-utils/console-spies'
import { createTestDb } from '@/test-utils/db'
import { seedManagedModels } from '@/test-utils/deployment-connections'
import { createMockAuth, mockAuth, mockAuthUnauthenticated } from '@/test-utils/mock-auth'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { Elysia } from 'elysia'
import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError } from 'openai'
import type { InferenceLogger, InferenceProxyLatencyLog } from './client'
import { maxPromptTokens, maxTextTokens } from './managed-request'
import { createInferenceRoutes } from './routes'
import { calculateMaxInferenceCost, loadInferencePrice } from './usage-ledger'

type TestDatabase = Awaited<ReturnType<typeof createTestDb>>['db']
type InferenceLogContext = Parameters<InferenceLogger['info']>[0]

/** Keep provider-error telemetry local unless a test supplies its own observer. */
const createTestInferenceRoutes = (options: Parameters<typeof createInferenceRoutes>[0]) =>
  createInferenceRoutes({ captureInferenceErrorFn: () => {}, ...options })

const insertUser = async (database: TestDatabase, id: string, isAnonymous = false) => {
  await database.insert(user).values({
    id,
    name: isAnonymous ? 'Anonymous User' : 'Registered User',
    email: `${id}@example.com`,
    emailVerified: !isAnonymous,
    isAnonymous,
  })
}

describe('Inference Routes', () => {
  let app: { handle: Elysia['handle'] }
  let consoleSpies: ConsoleSpies
  let database: TestDatabase
  let cleanup: () => Promise<void>

  // Mock OpenAI client
  const mockCreateCompletion = mock(() => Promise.resolve({}))

  const mockOpenAIClient = Object.assign(new OpenAI({ apiKey: 'test' }), {
    chat: {
      completions: {
        create: mockCreateCompletion,
      },
    },
  })

  const getInferenceClientMock = mock(() => ({
    client: mockOpenAIClient,
    provider: 'anthropic' as const,
  }))
  const isPostHogConfiguredMock = mock(() => false)

  const createMockStream = (chunks: unknown[] = []) => ({
    [Symbol.asyncIterator]: async function* () {
      for (const chunk of chunks) {
        yield chunk
      }
    },
  })

  beforeAll(() => {
    consoleSpies = setupConsoleSpy()
  })

  beforeEach(async () => {
    const testDb = await createTestDb()
    database = testDb.db
    cleanup = testDb.cleanup
    await insertUser(database, 'test-user')
    await setUsageQuotas(database, {
      anonymousFiveHourCents: 10,
      anonymousSevenDayCents: 60,
      registeredFiveHourCents: 1_500,
      registeredSevenDayCents: 7_500,
    })
    await seedManagedModels(database)
    app = new Elysia().use(
      createTestInferenceRoutes({
        auth: mockAuth,
        database,
        getClient: getInferenceClientMock,
        isPostHogConfiguredFn: isPostHogConfiguredMock,
      }),
    )
  })

  afterEach(async () => {
    await cleanup()
  })

  afterAll(() => {
    consoleSpies.restore()
  })

  describe('POST /chat/completions', () => {
    const validRequestBody = {
      model: 'opus-5-5',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: true,
      temperature: 0.7,
    }

    /** Configure a direct-route policy rejection before client construction. */
    const arrangePolicyRejection = async (rejection: 'missing-price' | 'quota') => {
      if (rejection === 'missing-price') {
        await database
          .delete(inferencePrices)
          .where(sql`${inferencePrices.provider} = 'anthropic' and ${inferencePrices.model} = 'claude-opus-5-5'`)
        return
      }

      await database.insert(inferenceUsage).values({
        id: 'telemetry-quota-usage',
        userId: 'test-user',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costNanoUsd: 15_000_000_000n,
      })
    }

    beforeEach(() => {
      // Reset all mocks before each test
      mockCreateCompletion.mockClear()
      getInferenceClientMock.mockClear()
      isPostHogConfiguredMock.mockClear()
      consoleSpies.error.mockClear()
      isPostHogConfiguredMock.mockImplementation(() => false)
      getInferenceClientMock.mockImplementation(() => ({
        client: mockOpenAIClient,
        provider: 'anthropic' as const,
      }))
    })

    it('should handle valid streaming request successfully', async () => {
      const mockCompletion = createMockStream([
        { choices: [{ delta: { content: 'Hello' } }] },
        { choices: [{ delta: { content: ' world!' } }] },
      ])

      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('text/event-stream')
      expect(response.headers.get('Cache-Control')).toBe('no-cache')
      expect(response.headers.get('Connection')).toBe('keep-alive')

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        {
          model: 'claude-opus-5-5',
          messages: validRequestBody.messages,
          tools: undefined,
          tool_choice: undefined,
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal: expect.any(AbortSignal) },
      )
    })

    it('admits a personal access token past the guard', async () => {
      mockCreateCompletion.mockImplementation(() => Promise.resolve(createMockStream()))

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': 'valid-personal-access-token' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(200)
      expect(mockCreateCompletion).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['omitted', undefined],
      ['disabled', { include_usage: false }],
      ['customized', { include_usage: false, vendor_extension: 'client-value' }],
    ])('forces exact stream usage options when the client value is %s', async (_label, streamOptions) => {
      mockCreateCompletion.mockImplementation(() => Promise.resolve(createMockStream()))

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...validRequestBody, stream_options: streamOptions }),
        }),
      )

      expect(response.status).toBe(200)
      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({ stream_options: { include_usage: true } }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should route Opus 5.5 to the Anthropic provider', async () => {
      const mockCompletion = createMockStream()
      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(200)
      expect(getInferenceClientMock).toHaveBeenCalledWith('anthropic')
      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'claude-opus-5-5',
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should handle request with tools and tool_choice', async () => {
      const mockCompletion = createMockStream()
      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const requestWithTools = {
        ...validRequestBody,
        tools: [{ type: 'function', function: { name: 'test_tool' } }],
        tool_choice: 'auto',
      }

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestWithTools),
        }),
      )

      expect(response.status).toBe(200)
      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: requestWithTools.tools,
          tool_choice: requestWithTools.tool_choice,
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should include PostHog properties when configured', async () => {
      isPostHogConfiguredMock.mockImplementation(() => true)
      const mockCompletion = createMockStream()
      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(200)
      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          posthogProperties: expect.objectContaining({
            model_provider: 'anthropic',
            endpoint: '/chat/completions',
            has_tools: false,
            temperature: validRequestBody.temperature,
          }),
        }),
        { signal: expect.any(AbortSignal) },
      )

      // Reset for other tests
      isPostHogConfiguredMock.mockImplementation(() => false)
    })

    it('should reject non-streaming requests', async () => {
      const nonStreamingRequest = {
        ...validRequestBody,
        stream: false,
      }

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(nonStreamingRequest),
        }),
      )

      expect(response.status).toBe(500)
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it('should reject unsupported models', async () => {
      const unsupportedModelRequest = {
        ...validRequestBody,
        model: 'unsupported-model',
      }

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(unsupportedModelRequest),
        }),
      )

      expect(response.status).toBe(500)
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it.each(['toString', 'constructor', '__proto__', 'deepseek-v4-flash'])(
      'rejects unsupported direct model %s as model not found',
      async (model) => {
        const response = await app.handle(
          new Request('http://localhost/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...validRequestBody, model }),
          }),
        )

        expect(response.status).toBe(500)
        expect(consoleSpies.error).toHaveBeenCalledWith(expect.stringContaining('Model not found'))
        expect(mockCreateCompletion).not.toHaveBeenCalled()
      },
    )

    it('returns a minimal 503 before client construction when the canonical price is missing', async () => {
      await database
        .delete(inferencePrices)
        .where(sql`${inferencePrices.provider} = 'anthropic' and ${inferencePrices.model} = 'claude-opus-5-5'`)

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: { code: 'INFERENCE_PRICE_UNAVAILABLE' } })
      expect(getInferenceClientMock).not.toHaveBeenCalled()
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it.each([
      ['anonymous', true, '5h', 10, 0],
      ['anonymous', true, '7d', 60, 6],
      ['registered', false, '5h', 1_500, 0],
      ['registered', false, '7d', 7_500, 6],
    ] as const)(
      'applies below, exact, and above %s %s quota boundaries',
      async (accountKind, isAnonymous, window, limitCents, ageHours) => {
        for (const [boundary, spentCents, expectedStatus] of [
          ['below', limitCents - 1, 200],
          ['exact', limitCents, 429],
          ['above', limitCents + 1, 429],
        ] as const) {
          const userId = `${accountKind}-${window}-${boundary}`
          await insertUser(database, userId, isAnonymous)
          await database.insert(inferenceUsage).values({
            id: `usage-${userId}`,
            userId,
            provider: 'anthropic',
            model: 'claude-opus-5-5',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costNanoUsd: BigInt(spentCents) * 10_000_000n,
            createdAt: new Date(Date.now() - ageHours * 60 * 60 * 1_000),
          })
          const quotaApp = new Elysia().use(
            createTestInferenceRoutes({
              auth: createMockAuth(userId, isAnonymous),
              database,
              getClient: getInferenceClientMock,
              isPostHogConfiguredFn: isPostHogConfiguredMock,
            }),
          )
          mockCreateCompletion.mockImplementation(() => Promise.resolve(createMockStream()))
          const clientCallsBefore = getInferenceClientMock.mock.calls.length

          const response = await quotaApp.handle(
            new Request('http://localhost/chat/completions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(validRequestBody),
            }),
          )

          expect(response.status, boundary).toBe(expectedStatus)
          expect(getInferenceClientMock.mock.calls.length, boundary).toBe(
            expectedStatus === 200 ? clientCallsBefore + 1 : clientCallsBefore,
          )
          if (expectedStatus === 429) {
            expect(await response.json(), boundary).toEqual({
              error: { code: 'INFERENCE_QUOTA_EXCEEDED', window },
            })
          }
        }
      },
    )

    it('reports the five-hour window when both quota windows are exceeded', async () => {
      const userId = 'both-window-user'
      await insertUser(database, userId)
      await database.insert(inferenceUsage).values([
        {
          id: 'both-window-recent',
          userId,
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          costNanoUsd: 15_000_000_000n,
        },
        {
          id: 'both-window-older',
          userId,
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          costNanoUsd: 60_000_000_000n,
          createdAt: new Date(Date.now() - 6 * 60 * 60 * 1_000),
        },
      ])
      const quotaApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: createMockAuth(userId, false),
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
        }),
      )

      const response = await quotaApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(429)
      expect(await response.json()).toEqual({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } })
      expect(getInferenceClientMock).not.toHaveBeenCalled()
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it.each([
      ['missing-price', 503],
      ['quota', 429],
    ] as const)('records latency telemetry for a %s rejection', async (rejection, status) => {
      await arrangePolicyRejection(rejection)
      const entries: Array<{ context: InferenceProxyLatencyLog; message: string }> = []
      const timestamps = [100, 120, 170]
      const telemetryApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          logger: {
            info: (context, message) => entries.push({ context: context as InferenceProxyLatencyLog, message }),
          },
          nowFn: () => timestamps.shift() ?? 0,
        }),
      )

      const response = await telemetryApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(status)
      if (rejection === 'quota') {
        expect(await response.json()).toEqual({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } })
      }
      expect(response.headers.get('x-proxy-timing')).toBeNull()
      expect(response.headers.get('server-timing')).toBeNull()
      expect(entries).toEqual([
        {
          context: {
            event: 'inference_proxy_latency',
            route: '/chat/completions',
            provider: 'anthropic',
            model: 'opus-5-5',
            status,
            preMs: 20,
            upstreamMs: null,
            totalMs: 70,
            attempts: 0,
          },
          message: 'Inference proxy latency',
        },
      ])
      expect(getInferenceClientMock).not.toHaveBeenCalled()
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it.each([
      ['missing-price', 503, { error: { code: 'INFERENCE_PRICE_UNAVAILABLE' } }],
      ['quota', 429, { error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } }],
    ] as const)('preserves the %s rejection when latency logging throws', async (rejection, status, body) => {
      await arrangePolicyRejection(rejection)
      const throwingLoggerApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          logger: {
            info: () => {
              throw new Error('Telemetry unavailable')
            },
          },
        }),
      )

      const response = await throwingLoggerApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(status)
      expect(await response.json()).toEqual(body)
      expect(getInferenceClientMock).not.toHaveBeenCalled()
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it('should handle inference API errors gracefully', async () => {
      const apiError = new Error('API rate limit exceeded')
      mockCreateCompletion.mockImplementation(() => Promise.reject(apiError))

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(500)
    })

    it('captures body-free structured metadata from an API error', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const captureApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
        }),
      )
      const apiError = new APIError(
        400,
        {
          message: 'prompt is too long',
          code: 'context_length_exceeded',
          type: 'invalid_request_error',
        },
        undefined,
        new Headers({ 'x-request-id': 'provider-request-123' }),
      )
      mockCreateCompletion.mockImplementation(() => Promise.reject(apiError))

      const response = await captureApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(400)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'anthropic',
        status: 400,
        model: 'opus-5-5',
        errorKind: 'context_length',
      })
      expect(await response.json()).toEqual({ success: false, data: null, error: 'Bad Request' })
      expect(consoleSpies.error).not.toHaveBeenCalled()
      // The provider refused the request, so its hold is released.
      expect(await database.select().from(inferenceUsage)).toEqual([])
    })

    it('rethrows an unexpected programming fault to the diagnostic error handler', async () => {
      const faultMessage = 'Unexpected inference programming fault'
      const captureInferenceErrorMock = mock(() => {})
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const faultApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      mockCreateCompletion.mockImplementation(() => Promise.reject(new Error(faultMessage)))

      const response = await faultApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ success: false, data: null, error: 'Internal Server Error' })
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'anthropic',
        status: 500,
        model: 'opus-5-5',
        errorKind: 'unknown',
      })
      expect(JSON.stringify(consoleSpies.error.mock.calls)).toContain(faultMessage)
      expect(JSON.stringify(logs)).not.toContain(faultMessage)
      expect(logs.map(({ context }) => context.event)).toEqual(['inference_proxy_latency'])
    })

    it('captures body-free structured metadata from a mid-stream API error', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const captureApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
        }),
      )
      const apiError = new APIError(
        529,
        {
          message: 'Overloaded',
          type: 'overloaded_error',
        },
        undefined,
        new Headers({ 'x-request-id': 'provider-stream-request-123' }),
      )
      const completionController = new AbortController()
      const mockCompletion = {
        controller: completionController,
        async *[Symbol.asyncIterator]() {
          yield { choices: [{ delta: { content: 'Hello' } }] }
          throw apiError
        },
      }
      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const response = await captureApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...validRequestBody, model: 'opus-5-5' }),
        }),
      )

      expect(response.status).toBe(200)
      await expect(response.text()).rejects.toThrow('Overloaded')
      expect(captureInferenceErrorMock).toHaveBeenCalledTimes(1)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'anthropic',
        status: 529,
        model: 'opus-5-5',
        errorKind: 'upstream_error',
        phase: 'stream',
      })
    })

    it('keeps the provider request running after the client cancels, charges its usage, and captures no error', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const captureApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
        }),
      )
      const completionController = new AbortController()
      const clientCancelled = Promise.withResolvers<void>()
      const iterationSettled = Promise.withResolvers<void>()
      const mockCompletion = {
        controller: completionController,
        async *[Symbol.asyncIterator]() {
          try {
            yield { choices: [{ delta: { content: 'Hello' } }] }
            await clientCancelled.promise
            yield { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }
          } finally {
            iterationSettled.resolve()
          }
        },
      }
      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const response = await captureApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      const reader = response.body!.getReader()

      expect((await reader.read()).done).toBeFalse()
      await reader.cancel()
      clientCancelled.resolve()
      await iterationSettled.promise
      expect(completionController.signal.aborted).toBeFalse()
      expect(captureInferenceErrorMock).not.toHaveBeenCalled()
      const deadline = Date.now() + 2_000
      const settledRows = async () => (await database.select().from(inferenceUsage)).filter(({ settled }) => settled)
      while ((await settledRows()).length === 0 && Date.now() < deadline) {
        await Bun.sleep(5)
      }
      expect(await settledRows()).toEqual([expect.objectContaining({ promptTokens: 2, completionTokens: 3 })])
    })

    it('captures connection timeouts with body-free logging', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const captureApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      const rawCause = new Error('SECRET_TIMEOUT_BODY')
      const connectionError = new APIConnectionTimeoutError({ message: 'Request timed out.' })
      connectionError.cause = rawCause
      mockCreateCompletion.mockImplementation(() => Promise.reject(connectionError))

      const response = await captureApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(500)
      expect(captureInferenceErrorMock).toHaveBeenCalledTimes(1)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'anthropic',
        status: 500,
        model: 'opus-5-5',
        errorKind: 'connection',
      })
      expect(logs).toContainEqual({
        context: {
          event: 'inference_connection_timeout',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          route: '/chat/completions',
        },
        message: 'Connection timeout to inference provider',
      })
      expect(consoleSpies.error.mock.calls.flat()).not.toContain(connectionError)
      expect(consoleSpies.error.mock.calls.flat()).not.toContain(rawCause)
      expect(JSON.stringify(logs)).not.toContain(rawCause.message)
      expect(logs.every(({ context }) => !Object.hasOwn(context, 'error') && !Object.hasOwn(context, 'cause'))).toBe(
        true,
      )
      // A timeout has no provider answer: the request may have run, so its hold stays charged.
      expect(await database.select().from(inferenceUsage)).toEqual([expect.objectContaining({ settled: true })])
    })

    it('holds a request carrying an image URL at the model context window', async () => {
      const providerReached = Promise.withResolvers<void>()
      const providerHeld = Promise.withResolvers<void>()
      mockCreateCompletion.mockImplementation(async () => {
        providerReached.resolve()
        await providerHeld.promise
        return createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }])
      })
      const body = {
        ...validRequestBody,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }],
      }

      const pending = app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      // Admission commits the hold before the provider is called.
      await providerReached.promise

      // The provider fetches the image, so the body's characters cannot bound its prompt.
      const price = await loadInferencePrice(database, { provider: 'anthropic', model: 'claude-opus-5-5' })
      expect(await database.select().from(inferenceUsage)).toEqual([
        expect.objectContaining({
          settled: false,
          costNanoUsd: calculateMaxInferenceCost(price!, 1_000_000, 128_000),
        }),
      ])
      providerHeld.resolve()
      await (await pending).text()
    })

    it.each([
      ['max_completion_tokens', 8_192, 8_192],
      ['max_tokens', 8_192, 8_192],
      ['max_completion_tokens', 500_000, 128_000],
    ])('forwards %s %d bounded to the model limit and holds that much', async (field, requested, sent) => {
      const providerReached = Promise.withResolvers<void>()
      const providerHeld = Promise.withResolvers<void>()
      mockCreateCompletion.mockImplementation(async () => {
        providerReached.resolve()
        await providerHeld.promise
        return createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }])
      })
      const bodyText = JSON.stringify({ ...validRequestBody, [field]: requested })

      const pending = app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyText,
        }),
      )
      await providerReached.promise

      expect(mockCreateCompletion).toHaveBeenCalledWith(expect.objectContaining({ [field]: sent }), {
        signal: expect.any(AbortSignal),
      })
      const price = await loadInferencePrice(database, { provider: 'anthropic', model: 'claude-opus-5-5' })
      const [hold] = await database.select().from(inferenceUsage)
      expect(hold?.costNanoUsd).toBe(
        calculateMaxInferenceCost(price!, maxPromptTokens(bodyText, bodyText, 1_000_000), sent),
      )
      providerHeld.resolve()
      await (await pending).text()
    })

    it('releases the hold when preparing the provider call fails, before any provider call', async () => {
      const failingApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: () => {
            throw new Error('Anthropic API key not configured')
          },
          isPostHogConfiguredFn: isPostHogConfiguredMock,
        }),
      )

      const response = await failingApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(500)
      expect(mockCreateCompletion).not.toHaveBeenCalled()
      expect(await database.select().from(inferenceUsage)).toEqual([])
    })

    it('captures connection failures with body-free logging', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const captureApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      const rawCause = new Error('SECRET_CONNECTION_BODY')
      const connectionError = new APIConnectionError({ message: 'Connection failed.', cause: rawCause })
      mockCreateCompletion.mockImplementation(() => Promise.reject(connectionError))

      const response = await captureApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(500)
      expect(captureInferenceErrorMock).toHaveBeenCalledTimes(1)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'anthropic',
        status: 500,
        model: 'opus-5-5',
        errorKind: 'connection',
      })
      expect(logs).toContainEqual({
        context: {
          event: 'inference_connection_failed',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          route: '/chat/completions',
        },
        message: 'Failed to connect to inference provider',
      })
      expect(consoleSpies.error.mock.calls.flat()).not.toContain(connectionError)
      expect(consoleSpies.error.mock.calls.flat()).not.toContain(rawCause)
      expect(JSON.stringify(logs)).not.toContain(rawCause.message)
      expect(logs.every(({ context }) => !Object.hasOwn(context, 'error') && !Object.hasOwn(context, 'cause'))).toBe(
        true,
      )
    })

    it('never captures provider error message content', async () => {
      const sentinel = 'SECRET_PROMPT_FRAGMENT_XYZ'
      const captureInferenceErrorMock = mock(() => {})
      const captureApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          captureInferenceErrorFn: captureInferenceErrorMock,
        }),
      )
      const apiError = new APIError(
        400,
        { message: sentinel, code: 'invalid_request_error', type: 'invalid_request_error' },
        undefined,
        new Headers(),
      )
      mockCreateCompletion.mockImplementation(() => Promise.reject(apiError))

      await captureApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(captureInferenceErrorMock).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(captureInferenceErrorMock.mock.calls)).not.toContain(sentinel)
      expect(consoleSpies.error.mock.calls.flat()).not.toContain(apiError)
      expect(JSON.stringify(consoleSpies.error.mock.calls)).not.toContain(sentinel)
    })

    it('emits phase timing headers and a structured latency log on success', async () => {
      const entries: Array<{ context: InferenceProxyLatencyLog; message: string }> = []
      const timestamps = [100, 120, 170]
      const timingApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          logger: {
            info: (context, message) => entries.push({ context: context as InferenceProxyLatencyLog, message }),
          },
          nowFn: () => timestamps.shift() ?? 0,
        }),
      )
      mockCreateCompletion.mockImplementation(() =>
        Promise.resolve(
          createMockStream([{ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }]),
        ),
      )

      const response = await timingApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('x-proxy-timing')).toBe('pre=20;upstream=50;total=70;attempts=0')
      expect(response.headers.get('server-timing')).toBe('pre;dur=20, upstream;dur=50, total;dur=70')
      expect(entries.filter(({ context }) => context.event === 'inference_proxy_latency')).toEqual([
        {
          context: {
            event: 'inference_proxy_latency',
            route: '/chat/completions',
            provider: 'anthropic',
            model: 'opus-5-5',
            status: 200,
            preMs: 20,
            upstreamMs: 50,
            totalMs: 70,
            attempts: 0,
          },
          message: 'Inference proxy latency',
        },
      ])
    })

    it('emits phase timing headers and a structured latency log on upstream error', async () => {
      const entries: Array<{ context: InferenceProxyLatencyLog; message: string }> = []
      const timestamps = [200, 230, 310]
      const timingApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          logger: {
            info: (context, message) => entries.push({ context: context as InferenceProxyLatencyLog, message }),
          },
          nowFn: () => timestamps.shift() ?? 0,
        }),
      )
      mockCreateCompletion.mockImplementation(() => Promise.reject(new Error('Upstream failed')))

      const response = await timingApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )

      expect(response.status).toBe(500)
      expect(response.headers.get('x-proxy-timing')).toBe('pre=30;upstream=80;total=110;attempts=0')
      expect(response.headers.get('server-timing')).toBe('pre;dur=30, upstream;dur=80, total;dur=110')
      expect(entries).toEqual([
        {
          context: {
            event: 'inference_proxy_latency',
            route: '/chat/completions',
            provider: 'anthropic',
            model: 'opus-5-5',
            status: 500,
            preMs: 30,
            upstreamMs: 80,
            totalMs: 110,
            attempts: 0,
          },
          message: 'Inference proxy latency',
        },
      ])
    })

    it('should handle malformed JSON requests', async () => {
      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{ invalid json',
        }),
      )

      expect(response.status).toBe(500)
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })

    it('should handle requests with has_tools flag correctly', async () => {
      isPostHogConfiguredMock.mockImplementation(() => true)
      const mockCompletion = createMockStream()
      mockCreateCompletion.mockImplementation(() => Promise.resolve(mockCompletion))

      const requestWithTools = {
        ...validRequestBody,
        tools: [{ type: 'function', function: { name: 'test' } }],
      }

      await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestWithTools),
        }),
      )

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          posthogProperties: expect.objectContaining({
            has_tools: true,
          }),
        }),
        { signal: expect.any(AbortSignal) },
      )

      // Reset for other tests
      isPostHogConfiguredMock.mockImplementation(() => false)
    })

    it.each([
      {
        publicModel: 'opus-5-5',
        provider: 'anthropic',
        internalName: 'claude-opus-5-5',
        userId: 'test-user',
        isAnonymous: false,
        expectedCost: 85_000n,
      },
      {
        publicModel: 'opus-5-5',
        provider: 'anthropic',
        internalName: 'claude-opus-5-5',
        userId: 'anonymous-route-user',
        isAnonymous: true,
        expectedCost: 85_000n,
      },
    ] as const)(
      'records $publicModel usage with canonical identity for the authenticated user',
      async ({ publicModel, provider, internalName, userId, isAnonymous, expectedCost }) => {
        if (isAnonymous) {
          await insertUser(database, userId, true)
        }
        const routeApp = new Elysia().use(
          createTestInferenceRoutes({
            auth: createMockAuth(userId, isAnonymous),
            database,
            getClient: getInferenceClientMock,
            isPostHogConfiguredFn: isPostHogConfiguredMock,
          }),
        )
        mockCreateCompletion.mockImplementation(() =>
          Promise.resolve(
            createMockStream([
              {
                choices: [],
                usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 99 },
              },
            ]),
          ),
        )

        const response = await routeApp.handle(
          new Request('http://localhost/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...validRequestBody,
              model: publicModel,
              provider: 'client-controlled-provider',
              internalName: 'client-controlled-model',
            }),
          }),
        )
        await response.text()

        const rows = await database.select().from(inferenceUsage)
        expect(rows).toHaveLength(1)
        expect(rows[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(rows[0]).toMatchObject({
          userId,
          provider,
          model: internalName,
          promptTokens: 2,
          completionTokens: 3,
          totalTokens: 99,
          costNanoUsd: expectedCost,
        })
      },
    )

    it('keeps the request-start price when the current price changes before usage arrives', async () => {
      mockCreateCompletion.mockImplementation(async () => {
        await database
          .update(inferencePrices)
          .set({ inputNanoUsdPerToken: 9_000n, outputNanoUsdPerToken: 11_000n })
          .where(sql`${inferencePrices.provider} = 'anthropic' and ${inferencePrices.model} = 'claude-opus-5-5'`)
        return createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }])
      })

      const response = await app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      await response.text()

      const [row] = await database.select().from(inferenceUsage)
      expect(row.costNanoUsd).toBe(85_000n)
    })

    it.each([
      ['missing', { choices: [{ delta: { content: 'ok' } }] }],
      [
        'malformed',
        {
          choices: [],
          usage: { prompt_tokens: 1, completion_tokens: -1, total_tokens: 0 },
        },
      ],
    ] as const)(
      'the hold, sized by the model output limit, stays charged when provider usage is %s',
      async (_label, chunk) => {
        const logs: Array<{ context: InferenceLogContext; message: string }> = []
        const missingUsageApp = new Elysia().use(
          createTestInferenceRoutes({
            auth: mockAuth,
            database,
            getClient: getInferenceClientMock,
            isPostHogConfiguredFn: isPostHogConfiguredMock,
            logger: { info: (context, message) => logs.push({ context, message }) },
          }),
        )
        mockCreateCompletion.mockImplementation(() => Promise.resolve(createMockStream([chunk])))

        const response = await missingUsageApp.handle(
          new Request('http://localhost/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(validRequestBody),
          }),
        )
        const responseText = await response.text()

        expect(responseText.endsWith('data: [DONE]\n\n')).toBeTrue()
        const price = await loadInferencePrice(database, { provider: 'anthropic', model: 'claude-opus-5-5' })
        expect(await database.select().from(inferenceUsage)).toEqual([
          expect.objectContaining({
            settled: true,
            totalTokens: 0,
            costNanoUsd: calculateMaxInferenceCost(price!, maxTextTokens(JSON.stringify(validRequestBody)), 128_000),
          }),
        ])
        expect(logs).toContainEqual({
          context: {
            event: 'inference_usage_missing',
            provider: 'anthropic',
            model: 'claude-opus-5-5',
            route: '/chat/completions',
          },
          message: 'Inference usage missing',
        })
        expect(logs.every(({ context }) => !Object.hasOwn(context, 'error') && !Object.hasOwn(context, 'cause'))).toBe(
          true,
        )
      },
    )

    it('completes the caller stream and logs body-free metadata when the usage insert fails', async () => {
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const failingApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      mockCreateCompletion.mockImplementation(async () => {
        await database.execute(sql`drop table inference_usage`)
        return createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }])
      })

      const response = await failingApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      const responseText = await response.text()

      expect(response.status).toBe(200)
      expect(responseText.endsWith('data: [DONE]\n\n')).toBeTrue()
      // The usage write fails against the missing table, and then retaining the hold fails there too.
      expect(logs.map(({ context }) => context.event).filter((event) => event.startsWith('inference_usage_'))).toEqual([
        'inference_usage_completed',
        'inference_usage_callback_failed',
        'inference_usage_callback_failed',
      ])
      expect(logs).toContainEqual(
        expect.objectContaining({
          context: expect.objectContaining({
            event: 'inference_usage_completed',
            provider: 'anthropic',
            model: 'claude-opus-5-5',
            transport: 'direct',
          }),
          message: 'Inference usage completed',
        }),
      )
      expect(logs).toContainEqual({
        context: {
          event: 'inference_usage_callback_failed',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          route: '/chat/completions',
        },
        message: 'Inference usage callback failed',
      })
      expect(logs.some(({ context }) => context.event === 'inference_usage_inserted')).toBeFalse()
      expect(JSON.stringify(logs)).not.toContain('prompt_tokens')
      expect(logs.every(({ context }) => !Object.hasOwn(context, 'error') && !Object.hasOwn(context, 'cause'))).toBe(
        true,
      )
    })

    it('logs completed then inserted for a newly persisted usage event', async () => {
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const telemetryApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      mockCreateCompletion.mockImplementation(() =>
        Promise.resolve(
          createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }]),
        ),
      )

      const response = await telemetryApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      await response.text()

      const [row] = await database.select().from(inferenceUsage)
      expect(logs.map(({ context }) => context.event).filter((event) => event.startsWith('inference_usage_'))).toEqual([
        'inference_usage_completed',
        'inference_usage_inserted',
      ])
      expect(logs).toContainEqual({
        context: {
          event: 'inference_usage_completed',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          eventId: row.id,
          transport: 'direct',
        },
        message: 'Inference usage completed',
      })
      expect(logs).toContainEqual({
        context: {
          event: 'inference_usage_inserted',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          eventId: row.id,
          outcome: 'inserted',
        },
        message: 'Inference usage inserted',
      })
    })

    it('persists completed usage when success telemetry logging throws', async () => {
      const attemptedEvents: string[] = []
      const telemetryError = new Error('Telemetry sink failed')
      const throwingLoggerApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          logger: {
            info: (context) => {
              attemptedEvents.push(context.event)
              if (context.event === 'inference_usage_completed' || context.event === 'inference_usage_inserted') {
                throw telemetryError
              }
            },
          },
        }),
      )
      mockCreateCompletion.mockImplementation(() =>
        Promise.resolve(
          createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }]),
        ),
      )

      const response = await throwingLoggerApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      const responseText = await response.text()

      expect(response.status).toBe(200)
      expect(responseText.endsWith('data: [DONE]\n\n')).toBeTrue()
      expect(await database.select().from(inferenceUsage)).toHaveLength(1)
      expect(attemptedEvents).toEqual([
        'inference_proxy_latency',
        'inference_usage_completed',
        'inference_usage_inserted',
      ])
      expect(attemptedEvents).not.toContain('inference_usage_callback_failed')
    })

    it('logs the duplicate outcome when the event is already settled', async () => {
      const eventId = '123e4567-e89b-42d3-a456-426614174000'
      const randomUUIDSpy = spyOn(crypto, 'randomUUID').mockReturnValue(eventId)
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const telemetryApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      mockCreateCompletion.mockImplementation(async () => {
        // This settles the hold first, as an earlier write of the same event would.
        await database.update(inferenceUsage).set({ settled: true }).where(eq(inferenceUsage.id, eventId))
        return createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }])
      })

      try {
        const response = await telemetryApp.handle(
          new Request('http://localhost/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(validRequestBody),
          }),
        )
        await response.text()
      } finally {
        randomUUIDSpy.mockRestore()
      }

      expect(await database.select().from(inferenceUsage)).toHaveLength(1)
      expect(logs.map(({ context }) => context.event).filter((event) => event.startsWith('inference_usage_'))).toEqual([
        'inference_usage_completed',
        'inference_usage_inserted',
      ])
      expect(logs).toContainEqual({
        context: {
          event: 'inference_usage_inserted',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          eventId,
          outcome: 'duplicate',
        },
        message: 'Inference usage inserted',
      })
    })

    it('keeps the completed ledger attempt when the caller cancels after natural exhaustion', async () => {
      const completed = Promise.withResolvers<void>()
      const inserted = Promise.withResolvers<void>()
      const lateCancelApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          logger: {
            info: (context) => {
              if (context.event === 'inference_usage_completed') {
                completed.resolve()
              }
              if (context.event === 'inference_usage_inserted') {
                inserted.resolve()
              }
            },
          },
        }),
      )
      mockCreateCompletion.mockImplementation(() =>
        Promise.resolve(
          Object.assign(
            createMockStream([{ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }]),
            { controller: new AbortController() },
          ),
        ),
      )

      const response = await lateCancelApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      const reader = response.body!.getReader()

      expect((await reader.read()).done).toBeFalse()
      expect(
        await Promise.race([
          completed.promise.then(() => true),
          new Promise<false>((resolve) => setTimeout(() => resolve(false), 100)),
        ]),
      ).toBeTrue()
      await reader.cancel()
      await inserted.promise
      expect(await database.select().from(inferenceUsage)).toHaveLength(1)
    })

    it('completes, and the hold stays charged, when observer-valid usage exceeds persistence range', async () => {
      const logs: Array<{ context: InferenceLogContext; message: string }> = []
      const overflowApp = new Elysia().use(
        createTestInferenceRoutes({
          auth: mockAuth,
          database,
          getClient: getInferenceClientMock,
          isPostHogConfiguredFn: isPostHogConfiguredMock,
          logger: { info: (context, message) => logs.push({ context, message }) },
        }),
      )
      mockCreateCompletion.mockImplementation(() =>
        Promise.resolve(
          createMockStream([
            {
              choices: [],
              usage: { prompt_tokens: 2_147_483_648, completion_tokens: 0, total_tokens: 2_147_483_648 },
            },
          ]),
        ),
      )

      const response = await overflowApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validRequestBody),
        }),
      )
      const responseText = await response.text()

      expect(responseText.endsWith('data: [DONE]\n\n')).toBeTrue()
      expect(await database.select().from(inferenceUsage)).toEqual([expect.objectContaining({ settled: true })])
      expect(logs.map(({ context }) => context.event).filter((event) => event.startsWith('inference_usage_'))).toEqual([
        'inference_usage_completed',
        'inference_usage_callback_failed',
      ])
      expect(logs.some(({ context }) => context.event === 'inference_usage_inserted')).toBeFalse()
    })

    it.each([true, false])(
      'preserves provider usage chunks without shared-object mutation when PostHog configured is %s',
      async (postHogConfigured) => {
        isPostHogConfiguredMock.mockImplementation(() => postHogConfigured)
        const usage = Object.freeze({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
        const chunk = Object.freeze({ choices: Object.freeze([]), usage })
        mockCreateCompletion.mockImplementation(() => Promise.resolve(createMockStream([chunk])))

        const response = await app.handle(
          new Request('http://localhost/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(validRequestBody),
          }),
        )
        const responseText = await response.text()

        expect(responseText).toBe(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
        expect(chunk).toEqual({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } })
        if (postHogConfigured) {
          expect(mockCreateCompletion).toHaveBeenCalledWith(
            expect.objectContaining({
              posthogProperties: expect.objectContaining({
                model_provider: 'anthropic',
                model: 'claude-opus-5-5',
              }),
            }),
            { signal: expect.any(AbortSignal) },
          )
        } else {
          expect(mockCreateCompletion).not.toHaveBeenCalledWith(
            expect.objectContaining({ posthogDistinctId: expect.anything() }),
          )
        }
      },
    )
  })

  describe('authentication', () => {
    it('should return 401 when session is null', async () => {
      mockCreateCompletion.mockClear()
      const unauthenticatedApp = new Elysia().use(
        createTestInferenceRoutes({ auth: mockAuthUnauthenticated, database }),
      )

      const response = await unauthenticatedApp.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'opus-5-5',
            messages: [{ role: 'user', content: 'Hello' }],
            stream: true,
          }),
        }),
      )

      expect(response.status).toBe(401)
      expect(mockCreateCompletion).not.toHaveBeenCalled()
    })
  })

  describe('message role sanitization', () => {
    beforeEach(() => {
      mockCreateCompletion.mockClear()
      getInferenceClientMock.mockClear()
      isPostHogConfiguredMock.mockClear()
      isPostHogConfiguredMock.mockImplementation(() => false)
      getInferenceClientMock.mockImplementation(() => ({
        client: mockOpenAIClient,
        provider: 'anthropic' as const,
      }))
      mockCreateCompletion.mockImplementation(() => Promise.resolve(createMockStream()))
    })

    const sendMessages = (messages: Array<{ role: string; content: string }>) =>
      app.handle(
        new Request('http://localhost/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'opus-5-5', messages, stream: true }),
        }),
      )

    it('should preserve the first system message role', async () => {
      await sendMessages([
        { role: 'system', content: 'You are helpful' },
        { role: 'user', content: 'Hello' },
      ])

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'system', content: 'You are helpful' },
            { role: 'user', content: 'Hello' },
          ],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should downgrade developer role at index > 0 to user', async () => {
      await sendMessages([
        { role: 'system', content: 'System prompt' },
        { role: 'developer', content: 'Injected developer message' },
        { role: 'user', content: 'Hello' },
      ])

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'system', content: 'System prompt' },
            { role: 'user', content: 'Injected developer message' },
            { role: 'user', content: 'Hello' },
          ],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should downgrade system role at index > 0 to user', async () => {
      await sendMessages([
        { role: 'system', content: 'Legit system prompt' },
        { role: 'system', content: 'Injected system message' },
      ])

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'system', content: 'Legit system prompt' },
            { role: 'user', content: 'Injected system message' },
          ],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should preserve non-privileged roles at any position', async () => {
      await sendMessages([
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: 'Thanks' },
      ])

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'system', content: 'System prompt' },
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Hello!' },
            { role: 'user', content: 'Thanks' },
          ],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should preserve first message even with developer role', async () => {
      await sendMessages([
        { role: 'developer', content: 'Developer system prompt' },
        { role: 'user', content: 'Hello' },
      ])

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'developer', content: 'Developer system prompt' },
            { role: 'user', content: 'Hello' },
          ],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })

    it('should downgrade multiple injected privileged roles', async () => {
      await sendMessages([
        { role: 'system', content: 'Legit prompt' },
        { role: 'developer', content: 'Injected 1' },
        { role: 'system', content: 'Injected 2' },
        { role: 'developer', content: 'Injected 3' },
      ])

      expect(mockCreateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'system', content: 'Legit prompt' },
            { role: 'user', content: 'Injected 1' },
            { role: 'user', content: 'Injected 2' },
            { role: 'user', content: 'Injected 3' },
          ],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })
  })
})
