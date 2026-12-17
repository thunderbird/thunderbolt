/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { user } from '@/db/auth-schema'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { orgModel, orgProviderConnection, orgSecret } from '@/db/schema'
import type { InferenceLogger } from '@/inference/client'
import type { InferenceDatabase, InferenceLedgerDatabase } from '@/inference/usage-ledger'
import type { ConsoleSpies } from '@/test-utils/console-spies'
import { setupConsoleSpy } from '@/test-utils/console-spies'
import type { QueryableDatabase } from '@/db/client'
import { createTestDb } from '@/test-utils/db'
import { seedManagedModels } from '@/test-utils/deployment-connections'
import { createMockAuth, createThrowingAuth, mockAuth, mockAuthUnauthenticated } from '@/test-utils/mock-auth'
import { createRejectingRateLimit } from '@/test-utils/rate-limit'
import { inferenceModelHeader } from '@shared/inference-usage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { createTinfoilKeepWarm } from './keep-warm'
import { createTinfoilRoutes, type TinfoilProxyLatencyLog, type TinfoilProxyLogger } from './routes'
import { createServer, type Server } from 'node:http'
import { z } from 'zod'
import { fetchWithTrailers, type TinfoilFetch } from './trailer-fetch'
import { createTinfoilUpstreamOriginStore, type TinfoilUpstreamOriginStore } from './upstream-origin'
import { tinfoilModelHeader, tinfoilRequestUsageMetricsHeader, tinfoilUsageMetricsHeader } from './usage-metrics'

// The bundled window of glm-5-3.
const glm53ContextWindow = 131072

type TestDatabase = Awaited<ReturnType<typeof createTestDb>>['db']

const enclaveUrl = 'https://inference.tinfoil.sh'
const testApiKey = 'test-tinfoil-key'
/** A usage report in Tinfoil's live format: 1,000 prompt and 100 completion tokens. */
const usageReport = 'prompt=1000,completion=100,total=1100,model=glm-5-3,cost_usd=0.00205'
const usageCounts = { promptTokens: 1_000, completionTokens: 100, totalTokens: 1_100 }
const upstreamTimeoutMessage = 'tinfoil upstream timeout'
const upstreamIdleTimeoutMessage = 'tinfoil upstream idle timeout'
const realFetch = (globalThis as Record<string, unknown>).__originalFetch as typeof fetch

const makeOkResponse = (body = 'ok', extraHeaders: Record<string, string> = {}) =>
  new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain', ...extraHeaders },
  })

/** Read the response body so capStream-style idle timers (if any) clear. */
const drain = async (res: Response): Promise<Response> => {
  if (res.body) {
    await res.arrayBuffer()
  }
  return res
}

/** Creates a fetch implementation whose pending request or response body follows its signal. */
const createAbortableFetch = (response?: Response) => {
  const started = Promise.withResolvers<AbortSignal>()
  const aborted = Promise.withResolvers<unknown>()
  const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal
    started.resolve(signal)

    if (!response) {
      return new Promise<Response>((_resolve, reject) => {
        const rejectOnAbort = () => {
          aborted.resolve(signal.reason)
          reject(signal.reason)
        }
        signal.addEventListener('abort', rejectOnAbort, { once: true })
        if (signal.aborted) {
          rejectOnAbort()
        }
      })
    }

    const trackAbort = () => aborted.resolve(signal.reason)
    signal.addEventListener('abort', trackAbort, { once: true })
    if (signal.aborted) {
      trackAbort()
      return Promise.reject(signal.reason)
    }

    const body = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal }) ?? null
    return Promise.resolve(
      new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
    )
  }) as unknown as typeof fetch

  return { fetchFn, started: started.promise, aborted: aborted.promise }
}

/** An upstream response whose usage report arrives as a trailer, as the real transport exposes it. */
const withTrailers = (response: Response, trailers: Promise<Headers | null>) => Object.assign(response, { trailers })

/**
 * Read a user's ledger rows once `expectedRows` of them are settled. The route settles a hold after it returns the
 * response headers, and a client that stops reading does not wait for that, so this polls for up to two seconds.
 */
const readLedger = async (database: TestDatabase, userId: string, expectedRows = 1) => {
  const deadline = Date.now() + 2_000
  const read = () => database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))
  for (let rows = await read(); ; rows = await read()) {
    if (rows.filter(({ settled }) => settled).length >= expectedRows || Date.now() > deadline) {
      return rows
    }
    await Bun.sleep(5)
  }
}

const insertUser = async (database: TestDatabase, id: string, isAnonymous: boolean) => {
  await database.insert(user).values({
    id,
    name: isAnonymous ? 'Anonymous User' : 'Registered User',
    email: `${id}@example.com`,
    emailVerified: !isAnonymous,
    isAnonymous,
  })
}

describe('createTinfoilRoutes', () => {
  let mockFetch: ReturnType<typeof mock>
  let consoleSpies: ConsoleSpies
  let database: TestDatabase
  let cleanup: () => Promise<void>

  beforeAll(() => {
    consoleSpies = setupConsoleSpy()
    mockFetch = mock(() => Promise.resolve(makeOkResponse()))
  })

  afterAll(() => {
    consoleSpies.restore()
  })

  beforeEach(async () => {
    const testDb = await createTestDb()
    database = testDb.db
    cleanup = testDb.cleanup
    // Admission writes a hold for the session user, whose row it references.
    await insertUser(database, 'test-user', false)
    await seedManagedModels(database)
    mockFetch.mockReset()
    mockFetch.mockImplementation(() => Promise.resolve(makeOkResponse()))
    consoleSpies.error.mockClear()
  })

  afterEach(async () => {
    await cleanup()
  })

  /** Change the seeded Tinfoil connection and its key, as an admin would. */
  const configureTinfoil = async ({ url, key, enabled }: { url?: string; key?: string; enabled?: boolean }) => {
    const [connection] = await database
      .select()
      .from(orgProviderConnection)
      .where(eq(orgProviderConnection.provider, 'tinfoil'))
    await database
      .update(orgProviderConnection)
      .set({ ...(url && { url }), ...(enabled !== undefined && { enabled }) })
      .where(eq(orgProviderConnection.id, connection.id))
    if (connection.secretId && (key || url)) {
      await database
        .update(orgSecret)
        .set({ ...(key && { value: key }), ...(url && { boundUrl: url }) })
        .where(eq(orgSecret.id, connection.secretId))
    }
  }

  const buildApp = (
    overrides: {
      apiKey?: string
      enclaveUrl?: string
      auth?: typeof mockAuth
      fetchFn?: TinfoilFetch
      logger?: TinfoilProxyLogger
      usageLogger?: InferenceLogger
      database?: InferenceLedgerDatabase & QueryableDatabase
      nowFn?: () => number
      upstreamHeadersTimeoutMs?: number
      upstreamIdleTimeoutMs?: number
      upstreamOriginStore?: TinfoilUpstreamOriginStore
      captureInferenceErrorFn?: Parameters<typeof createTinfoilRoutes>[0]['captureInferenceErrorFn']
      rateLimit?: Parameters<typeof createTinfoilRoutes>[0]['rateLimit']
    } = {},
  ) =>
    new Elysia().use(
      createTinfoilRoutes({
        auth: overrides.auth ?? mockAuth,
        fetchFn: overrides.fetchFn ?? (mockFetch as unknown as typeof fetch),
        logger: overrides.logger,
        usageLogger: overrides.usageLogger,
        database: overrides.database ?? database,
        nowFn: overrides.nowFn,
        apiKey: overrides.apiKey ?? testApiKey,
        enclaveUrl: overrides.enclaveUrl ?? enclaveUrl,
        upstreamHeadersTimeoutMs: overrides.upstreamHeadersTimeoutMs,
        upstreamIdleTimeoutMs: overrides.upstreamIdleTimeoutMs,
        upstreamOriginStore: overrides.upstreamOriginStore,
        captureInferenceErrorFn: overrides.captureInferenceErrorFn ?? (() => {}),
        rateLimit: overrides.rateLimit,
      }),
    )

  /** The test database, counting reads so a test can pin that admission never ran. */
  const createCountingDatabase = () => {
    const policySelects = { count: 0 }
    const countingDatabase: InferenceLedgerDatabase & QueryableDatabase = {
      execute: database.execute,
      delete: database.delete,
      transaction: database.transaction,
      insert: database.insert,
      update: database.update,
      select: ((fields) => {
        policySelects.count += 1
        return database.select(fields)
      }) as InferenceDatabase['select'],
    }
    return { countingDatabase, policySelects }
  }

  describe('configuration', () => {
    it('returns 503 when the Tinfoil API key is not configured', async () => {
      const app = buildApp({ apiKey: '' })
      const res = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      expect(res.status).toBe(503)
      expect(await res.text()).toBe('Tinfoil provider not configured')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('the stored Tinfoil connection', () => {
    const buildDefaultApp = () =>
      new Elysia().use(
        createTinfoilRoutes({
          auth: mockAuth,
          database,
          fetchFn: mockFetch as unknown as typeof fetch,
          captureInferenceErrorFn: () => {},
        }),
      )
    const getModels = (app: { handle: (request: Request) => Promise<Response> }) =>
      app.handle(new Request('http://localhost/tinfoil/models', { method: 'GET' }))

    it('sends the stored key to the stored enclave URL, read per request', async () => {
      await configureTinfoil({ url: 'https://inference.tinfoil.sh/v1', key: 'stored-tinfoil-key' })
      const app = buildDefaultApp()
      await drain(await getModels(app))
      const [calledUrl, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe('https://inference.tinfoil.sh/v1/models')
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer stored-tinfoil-key')

      await database.update(orgSecret).set({ value: 'rotated-tinfoil-key' })
      await drain(await getModels(app))
      const [, rotated] = mockFetch.mock.calls[1] as [string, RequestInit]
      expect(new Headers(rotated.headers).get('authorization')).toBe('Bearer rotated-tinfoil-key')
    })

    it('sends a stored key only to its stored URL, whatever enclaveUrl says without apiKey', async () => {
      await configureTinfoil({ url: 'https://inference.tinfoil.sh/v1', key: 'stored-tinfoil-key' })
      const app = new Elysia().use(
        createTinfoilRoutes({
          auth: mockAuth,
          database,
          fetchFn: mockFetch as unknown as typeof fetch,
          enclaveUrl: 'https://elsewhere.tinfoil.sh/v1',
          captureInferenceErrorFn: () => {},
        }),
      )
      await drain(await getModels(app))
      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe('https://inference.tinfoil.sh/v1/models')
    })

    it('answers 503 and never falls back to TINFOIL_API_KEY when the connection is off', async () => {
      const savedKey = process.env.TINFOIL_API_KEY
      process.env.TINFOIL_API_KEY = 'env-key-must-not-be-sent'
      clearSettingsCache()
      try {
        await configureTinfoil({ enabled: false })
        const usageLogger = { info: mock(), error: mock() }
        const res = await getModels(
          new Elysia().use(
            createTinfoilRoutes({
              auth: mockAuth,
              database,
              fetchFn: mockFetch as unknown as typeof fetch,
              usageLogger,
              captureInferenceErrorFn: () => {},
            }),
          ),
        )
        expect(res.status).toBe(503)
        expect(usageLogger.error).toHaveBeenCalledWith(
          { event: 'deployment_connection_unavailable', provider: 'tinfoil' },
          'The Tinfoil connection is off or has no key',
        )
        expect(await res.text()).toBe('Tinfoil provider not configured')
        expect(mockFetch).not.toHaveBeenCalled()
      } finally {
        if (savedKey === undefined) {
          delete process.env.TINFOIL_API_KEY
        } else {
          process.env.TINFOIL_API_KEY = savedKey
        }
        clearSettingsCache()
      }
    })
  })

  describe('method allowlist', () => {
    it.each(['PUT', 'DELETE', 'PATCH'])('returns 405 for disallowed method %s', async (method) => {
      const app = buildApp()
      const res = await app.handle(new Request('http://localhost/tinfoil/anything', { method, body: '' }))

      expect(res.status).toBe(405)
      expect(await res.text()).toBe('Method not allowed')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('header handling', () => {
    it('rejects an authenticated x-api-key before rate limiting, admission, or upstream forwarding', async () => {
      const { countingDatabase, policySelects } = createCountingDatabase()
      const { rateLimit, seenUserIds } = createRejectingRateLimit()
      const app = buildApp({ database: countingDatabase, rateLimit })

      const response = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          headers: { 'x-api-key': 'valid-personal-access-token' },
          body: 'opaque-bytes',
        }),
      )
      const body = await response.text()

      expect(response.status).toBe(403)
      expect(JSON.parse(body)).toEqual({ error: { code: 'WEB_LOGIN_REQUIRED' } })
      expect(seenUserIds).toEqual([])
      expect(policySelects.count).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('applies the rate limit to the resolved user before admission or upstream forwarding', async () => {
      const { countingDatabase, policySelects } = createCountingDatabase()
      const { rateLimit, seenUserIds } = createRejectingRateLimit()
      const app = buildApp({ database: countingDatabase, rateLimit })

      const response = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )

      expect(response.status).toBe(429)
      expect(seenUserIds).toEqual(['test-user'])
      expect(policySelects.count).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('forwards an authenticated x-api-key when confidential API keys are enabled', async () => {
      process.env.CONFIDENTIAL_API_KEYS_ENABLED = 'true'
      clearSettingsCache()
      try {
        const app = buildApp()

        const response = await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: { 'x-api-key': 'valid-personal-access-token' },
            body: 'opaque-bytes',
          }),
        )

        expect(response.status).toBe(200)
        expect(mockFetch).toHaveBeenCalled()
      } finally {
        delete process.env.CONFIDENTIAL_API_KEYS_ENABLED
        clearSettingsCache()
      }
    })

    it('strips inbound Authorization and injects the server bearer key', async () => {
      const app = buildApp()
      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer client-supplied-secret',
              'content-type': 'application/octet-stream',
            },
            body: 'opaque-bytes',
          }),
        ),
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      const sent = init.headers as Headers
      expect(sent.get('authorization')).toBe(`Bearer ${testApiKey}`)
      expect(sent.get('authorization')).not.toBe('Bearer client-supplied-secret')
    })

    it('strips hop-by-hop headers (cookie, host, connection)', async () => {
      const app = buildApp()
      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: {
              cookie: 'session=abc',
              connection: 'keep-alive',
              host: 'client-supplied.example',
            },
            body: 'opaque-bytes',
          }),
        ),
      )

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      const sent = init.headers as Headers
      expect(sent.get('cookie')).toBeNull()
      expect(sent.get('connection')).toBeNull()
      expect(sent.get('host')).toBeNull()
      expect(sent.get('te')).toBeNull()
      expect(sent.get('trailer')).toBeNull()
    })

    it('does not forward X-Tinfoil-Enclave-Url upstream', async () => {
      const app = buildApp()
      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: { 'X-Tinfoil-Enclave-Url': 'https://router.inf6.tinfoil.sh' },
            body: 'opaque-bytes',
          }),
        ),
      )

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      const sent = init.headers as Headers
      expect(sent.get('x-tinfoil-enclave-url')).toBeNull()
    })

    it('does not forward Thunderbolt client identity headers upstream', async () => {
      const app = buildApp()
      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: {
              'X-App-Version': '1.2.3',
              'X-App-Language': 'de',
              'X-Device-ID': 'cli-device-id',
              'X-Device-Name': 'Workstation',
            },
            body: 'opaque-bytes',
          }),
        ),
      )

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      const sent = init.headers as Headers
      expect(sent.get('x-app-version')).toBeNull()
      expect(sent.get('x-app-language')).toBeNull()
      expect(sent.get('x-device-id')).toBeNull()
      expect(sent.get('x-device-name')).toBeNull()
    })

    it('strips response hop-by-hop headers and the trailer announcement while preserving content encoding', async () => {
      mockFetch.mockResolvedValueOnce(
        makeOkResponse('opaque', {
          connection: 'keep-alive',
          'transfer-encoding': 'chunked',
          trailer: 'X-Tinfoil-Usage-Metrics',
          'content-encoding': 'br',
        }),
      )
      const app = buildApp()

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(res.headers.get('connection')).toBeNull()
      expect(res.headers.get('transfer-encoding')).toBeNull()
      expect(res.headers.get('trailer')).toBeNull()
      expect(res.headers.get('content-encoding')).toBe('br')
      await res.arrayBuffer()
    })

    it('strips upstream CORS headers so only our own middleware sets them', async () => {
      // The enclave emits a duplicated `Access-Control-Allow-Credentials: true, true`
      // that browsers reject; relaying any upstream access-control-* would fight
      // our cors() middleware.
      mockFetch.mockResolvedValueOnce(
        makeOkResponse('opaque', {
          'access-control-allow-credentials': 'true, true',
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'X-Upstream-Only',
          'ehbp-response-nonce': 'abc123',
        }),
      )
      const app = buildApp()

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(res.headers.get('access-control-allow-credentials')).toBeNull()
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(res.headers.get('access-control-expose-headers')).toBeNull()
      expect(res.headers.get('ehbp-response-nonce')).toBe('abc123')
      await res.arrayBuffer()
    })
  })

  describe('body forwarding', () => {
    it('relays EHBP request and response bytes and headers unchanged', async () => {
      const requestPayload = new Uint8Array([0x00, 0xff, 0x01, 0x80])
      const responseChunks = [new Uint8Array([0xfe, 0x02]), new Uint8Array([0x00, 0x7f])]
      const requestBody = Promise.withResolvers<Uint8Array>()
      const requestEncapsulatedKey = Promise.withResolvers<string | null>()
      const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = init?.headers as Headers
        const body = init?.body as ReadableStream<Uint8Array>
        requestEncapsulatedKey.resolve(headers.get('ehbp-encapsulated-key'))
        requestBody.resolve(new Uint8Array(await new Response(body).arrayBuffer()))

        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of responseChunks) {
                controller.enqueue(chunk)
              }
              controller.close()
            },
          }),
          { headers: { 'Ehbp-Response-Nonce': 'response-nonce' } },
        )
      }) as unknown as typeof fetch
      const app = buildApp({ fetchFn })

      const res = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          headers: { 'Ehbp-Encapsulated-Key': 'encapsulated-key' },
          body: requestPayload,
        }),
      )

      expect(await requestBody.promise).toEqual(requestPayload)
      expect(await requestEncapsulatedKey.promise).toBe('encapsulated-key')
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0xfe, 0x02, 0x00, 0x7f]))
      expect(res.headers.get('ehbp-response-nonce')).toBe('response-nonce')
    })

    it('forwards the request body for POST requests', async () => {
      const app = buildApp()
      const payload = new Uint8Array([0x01, 0x02, 0x03, 0x04])

      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: payload,
          }),
        ),
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [calledUrl, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${enclaveUrl}/v1/chat/completions`)
      expect(init.body).not.toBeNull()
      expect(init.method).toBe('POST')
    })

    it('forwards JSON bodies untouched (parse: none keeps the stream intact)', async () => {
      const app = buildApp()
      const jsonBody = JSON.stringify({ model: 'glm-5-2', messages: [] })

      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: jsonBody,
          }),
        ),
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(init.body).not.toBeNull()
    })

    it('does not forward a body for GET requests', async () => {
      const app = buildApp()
      await drain(await app.handle(new Request('http://localhost/tinfoil/v1/models', { method: 'GET' })))

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(init.body).toBeNull()
    })
  })

  describe('confidential managed usage policy', () => {
    it.each(['unknown', 'opus-5-5', 'constructor', '__proto__', ''])(
      'rejects invalid model header %s before forwarding',
      async (model) => {
        const response = await buildApp().handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: { [inferenceModelHeader]: model },
            body: 'opaque-bytes',
          }),
        )
        expect(response.status).toBe(400)
        expect(await response.text()).toContain(inferenceModelHeader)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('answers 404 ORG_MODEL_UNAVAILABLE before forwarding when the admin turned the model off', async () => {
      await database.update(orgModel).set({ enabled: false }).where(eq(orgModel.catalogModel, 'glm-5-3'))
      const response = await buildApp().handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          headers: { [inferenceModelHeader]: 'glm-5-3' },
          body: 'opaque-bytes',
        }),
      )
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('answers chat 404 and the proxy 503, with no upstream call, once the Tinfoil connection is removed', async () => {
      await database.update(orgProviderConnection).set({ deletedAt: new Date(), secretId: null })
      const chat = await buildApp().handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          headers: { [inferenceModelHeader]: 'glm-5-3' },
          body: 'opaque-bytes',
        }),
      )
      expect(chat.status).toBe(404)
      expect(await chat.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
      const voice = await new Elysia()
        .use(
          createTinfoilRoutes({
            auth: mockAuth,
            database,
            fetchFn: mockFetch as unknown as typeof fetch,
            captureInferenceErrorFn: () => {},
          }),
        )
        .handle(new Request('http://localhost/tinfoil/models', { method: 'GET' }))
      expect(voice.status).toBe(503)
      expect(await voice.text()).toBe('Tinfoil provider not configured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('does not refuse voice because the default chat model is off', async () => {
      await database.update(orgModel).set({ enabled: false }).where(eq(orgModel.catalogModel, 'glm-5-3'))
      const response = await buildApp().handle(
        new Request('http://localhost/tinfoil/v1/audio/speech', { method: 'POST', body: 'opaque-bytes' }),
      )
      expect(response.status).toBe(200)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['glm-5-3', '1800', '5750'],
      ['deepseek-v4-1-flash', '600', '1450'],
      ['kimi-k3-1-pro', '4000', '20000'],
      ['glm-5-3-flash', '300', '700'],
      ['glm-5-2', '1500', '5250'],
      ['deepseek-v4-flash', '300', '700'],
    ])(
      'charges %s at its catalog price from the enclave usage header and pins the model upstream',
      async (model, inputRate, outputRate) => {
        const userId = `priced-${model}`
        await insertUser(database, userId, false)
        mockFetch.mockResolvedValueOnce(makeOkResponse('ok', { [tinfoilUsageMetricsHeader]: usageReport }))
        const entries: Parameters<InferenceLogger['info']>[0][] = []
        const response = await buildApp({
          auth: createMockAuth(userId, false),
          usageLogger: {
            info: (entry) => {
              entries.push(entry)
            },
          },
        }).handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: { [inferenceModelHeader]: model },
            body: 'opaque-bytes',
          }),
        )
        expect(response.status).toBe(200)
        await response.arrayBuffer()

        const [row] = await readLedger(database, userId)
        expect(row).toMatchObject({
          provider: 'tinfoil',
          model,
          ...usageCounts,
          costNanoUsd: 1_000n * BigInt(inputRate) + 100n * BigInt(outputRate),
        })
        const upstreamHeaders = new Headers((mockFetch.mock.calls[0] as [string, RequestInit])[1].headers)
        expect(upstreamHeaders.has(inferenceModelHeader)).toBe(false)
        expect(upstreamHeaders.get(tinfoilModelHeader)).toBe(model)
        expect(upstreamHeaders.get(tinfoilRequestUsageMetricsHeader)).toBe('true')
        expect(entries).toEqual([
          expect.objectContaining({
            event: 'inference_usage_completed',
            provider: 'tinfoil',
            model,
            transport: 'tinfoil',
          }),
          expect.objectContaining({
            event: 'inference_usage_inserted',
            provider: 'tinfoil',
            model,
            outcome: 'inserted',
          }),
        ])
      },
    )

    it('charges a streamed chat from the trailer that follows its body, with cached tokens at the cached rate', async () => {
      const userId = 'streamed-chat'
      await insertUser(database, userId, false)
      mockFetch.mockResolvedValueOnce(
        withTrailers(
          makeOkResponse('sealed-stream'),
          Promise.resolve(new Headers({ [tinfoilUsageMetricsHeader]: `${usageReport},cached_prompt_tokens=400` })),
        ),
      )

      const response = await buildApp({ auth: createMockAuth(userId, false) }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )

      expect(await response.text()).toBe('sealed-stream')
      expect(await readLedger(database, userId)).toEqual([
        expect.objectContaining({
          model: 'glm-5-3',
          ...usageCounts,
          costNanoUsd: 600n * 1_800n + 400n * 450n + 100n * 5_750n,
        }),
      ])
    })

    it('settles the hold before the client sees the end of the response', async () => {
      const userId = 'settled-before-end'
      await insertUser(database, userId, false)
      const trailers = Promise.withResolvers<Headers | null>()
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          controller.enqueue(new TextEncoder().encode('sealed'))
          controller.close()
          // The usage trailer arrives after the body, as it does from the enclave.
          setTimeout(() => trailers.resolve(new Headers({ [tinfoilUsageMetricsHeader]: usageReport })), 20)
        },
      })
      mockFetch.mockResolvedValueOnce(withTrailers(new Response(body), trailers.promise))

      const response = await buildApp({ auth: createMockAuth(userId, false) }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )
      await response.arrayBuffer()

      // Read once, without polling: a next request sent as soon as this one ends must find it settled.
      expect(await database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))).toEqual([
        expect.objectContaining({ settled: true, ...usageCounts }),
      ])
    })

    it('keeps reading to the trailer after the client stops, without aborting the enclave request', async () => {
      const userId = 'stopped-chat'
      await insertUser(database, userId, false)
      const encoder = new TextEncoder()
      const resume = Promise.withResolvers<void>()
      const trailers = Promise.withResolvers<Headers | null>()
      const chunks = ['first', 'second']
      const upstreamSignal = Promise.withResolvers<AbortSignal>()
      const fetchFn: TinfoilFetch = async (_url, init) => {
        upstreamSignal.resolve(init.signal)
        const body = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            if (chunks.length === 1) {
              await resume.promise
            }
            const next = chunks.shift()
            if (next === undefined) {
              controller.close()
              // The real transport settles trailers only once the body is read to its end.
              trailers.resolve(new Headers({ [tinfoilUsageMetricsHeader]: usageReport }))
              return
            }
            controller.enqueue(encoder.encode(next))
          },
        })
        return withTrailers(new Response(body), trailers.promise)
      }

      const response = await buildApp({ auth: createMockAuth(userId, false), fetchFn }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
      await reader.cancel()
      resume.resolve()

      expect(await readLedger(database, userId)).toEqual([expect.objectContaining(usageCounts)])
      expect((await upstreamSignal.promise).aborted).toBe(false)
    })

    it.each([
      ['no report', makeOkResponse('ok')],
      ['a malformed report', makeOkResponse('ok', { [tinfoilUsageMetricsHeader]: 'prompt=1,completion=x' })],
      ['a body that never completes', withTrailers(makeOkResponse('ok'), Promise.resolve(null))],
    ])('logs a usage gap for a successful chat with %s, and the hold stays charged', async (_, upstreamResponse) => {
      const userId = `usage-gap-${_.replaceAll(' ', '-')}`
      await insertUser(database, userId, false)
      mockFetch.mockResolvedValueOnce(upstreamResponse)
      const usageLogger = { info: mock() }

      const response = await buildApp({ auth: createMockAuth(userId, false), usageLogger }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )
      await response.arrayBuffer()
      await Bun.sleep(20)

      expect(usageLogger.info).toHaveBeenCalledWith(
        {
          event: 'inference_usage_missing',
          provider: 'tinfoil',
          model: 'glm-5-3',
          route: '/tinfoil/v1/chat/completions',
        },
        'Inference usage missing',
      )
      // The enclave ran the request, so its hold stays charged: the whole window at the higher output rate.
      expect(await readLedger(database, userId, 0)).toEqual([
        expect.objectContaining({
          settled: true,
          costNanoUsd: BigInt(glm53ContextWindow) * 5_750n,
        }),
      ])
    })

    it('overrides client-supplied usage-metrics and model headers with the server values', async () => {
      const response = await buildApp().handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          headers: {
            [inferenceModelHeader]: 'deepseek-v4-1-flash',
            [tinfoilModelHeader]: 'glm-5-3',
            [tinfoilRequestUsageMetricsHeader]: 'false',
          },
          body: 'opaque-bytes',
        }),
      )
      await response.arrayBuffer()

      const upstreamHeaders = new Headers((mockFetch.mock.calls[0] as [string, RequestInit])[1].headers)
      expect(upstreamHeaders.get(tinfoilModelHeader)).toBe('deepseek-v4-1-flash')
      expect(upstreamHeaders.get(tinfoilRequestUsageMetricsHeader)).toBe('true')
    })

    it.each([
      [
        'prefixed base',
        'https://inference.tinfoil.sh/v1',
        '/chat/completions?stream=true',
        'https://inference.tinfoil.sh/v1/chat/completions?stream=true',
      ],
      [
        'unprefixed base',
        'https://inference.tinfoil.sh',
        '/v1/chat/completions?stream=true',
        'https://inference.tinfoil.sh/v1/chat/completions?stream=true',
      ],
    ] as const)(
      'classifies the exact resolved POST pathname with a %s and preserves its query',
      async (_, base, path, expectedUrl) => {
        const userId = `managed-${_.replaceAll(' ', '-')}`
        await insertUser(database, userId, false)
        mockFetch.mockResolvedValueOnce(makeOkResponse('ok', { [tinfoilUsageMetricsHeader]: usageReport }))
        const entries: Array<{ context: Parameters<InferenceLogger['info']>[0]; message: string }> = []
        const usageLogger: InferenceLogger = {
          info: (context, message) => entries.push({ context, message }),
        }
        const app = buildApp({
          auth: createMockAuth(userId, false),
          enclaveUrl: base,
          usageLogger,
        })

        const response = await app.handle(
          new Request(`http://localhost/tinfoil${path}`, {
            method: 'POST',
            headers: { 'X-Untrusted-Model': 'not-glm' },
            body: 'opaque-client-claims-another-model',
          }),
        )
        await response.arrayBuffer()

        const [upstreamUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
        expect(upstreamUrl).toBe(expectedUrl)
        const [row] = await readLedger(database, userId)
        expect(row).toMatchObject({ provider: 'tinfoil', model: 'glm-5-3', ...usageCounts })
        expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(entries).toEqual([
          {
            context: {
              event: 'inference_usage_completed',
              provider: 'tinfoil',
              model: 'glm-5-3',
              eventId: row?.id,
              transport: 'tinfoil',
            },
            message: 'Inference usage completed',
          },
          {
            context: {
              event: 'inference_usage_inserted',
              provider: 'tinfoil',
              model: 'glm-5-3',
              eventId: row?.id,
              outcome: 'inserted',
            },
            message: 'Inference usage inserted',
          },
        ])
        const serializedEntries = JSON.stringify(entries)
        expect(serializedEntries).not.toContain(userId)
        expect(serializedEntries).not.toContain('opaque-client')
        expect(serializedEntries).not.toContain('1500')
        expect(serializedEntries).not.toContain('5250')
      },
    )

    it('classifies a percent-encoded equivalent pathname while preserving its URL bytes and query', async () => {
      const response = await buildApp().handle(
        new Request('http://localhost/tinfoil/v1/%63hat/completions?stream=true', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      const [upstreamUrl, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(new Headers(init.headers).get(tinfoilRequestUsageMetricsHeader)).toBe('true')
      expect(upstreamUrl).toBe('https://inference.tinfoil.sh/v1/%63hat/completions?stream=true')
      await response.arrayBuffer()
    })

    it.each([
      '/v1/chat/completions/',
      '/v1/%63hat/completions%',
      '/v1/chat/completion',
      '/v1/chat/completions-extra',
      '/chat/completions',
      '/v1/embeddings',
      '/v1/responses',
      '/v1/completions',
    ])('rejects POST %s before any quota read or upstream call', async (path) => {
      const { countingDatabase, policySelects } = createCountingDatabase()
      const request = new Request(`http://localhost/tinfoil${path}`, { method: 'POST', body: 'opaque-bytes' })
      const response = await buildApp({ database: countingDatabase }).handle(request)

      expect(response.status).toBe(404)
      expect(policySelects.count).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['GET', '/v1/chat/completions'],
      ['OPTIONS', '/v1/chat/completions'],
      ['GET', '/v1/models'],
      ['POST', '/v1/audio/transcriptions'],
      ['POST', '/v1/audio/speech'],
    ] as const)('does not apply managed policy to %s %s', async (method, path) => {
      const { countingDatabase, policySelects } = createCountingDatabase()
      const request = new Request(`http://localhost/tinfoil${path}`, {
        method,
        body: method === 'POST' ? 'opaque-bytes' : undefined,
      })
      const response = await buildApp({ database: countingDatabase }).handle(request)

      expect(response.status).toBe(200)
      expect(policySelects.count).toBe(0)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const upstreamHeaders = new Headers((mockFetch.mock.calls[0] as [string, RequestInit])[1].headers)
      expect(upstreamHeaders.has(tinfoilRequestUsageMetricsHeader)).toBe(false)
      expect(upstreamHeaders.has(tinfoilModelHeader)).toBe(false)
      await response.arrayBuffer()
    })

    it.each([undefined, 'glm-5-3', 'deepseek-v4-1-flash', 'glm-5-3-flash', 'glm-5-2', 'deepseek-v4-flash'])(
      'rejects before fetch when the price for header %s is missing',
      async (model) => {
        await database
          .delete(inferencePrices)
          .where(and(eq(inferencePrices.provider, 'tinfoil'), eq(inferencePrices.model, model ?? 'glm-5-3')))
        const app = buildApp()

        const response = await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            headers: model === undefined ? {} : { [inferenceModelHeader]: model },
            body: 'opaque-bytes',
          }),
        )

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: { code: 'INFERENCE_PRICE_UNAVAILABLE' } })
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('logs a missing price as inference_price_unavailable', async () => {
      await database
        .delete(inferencePrices)
        .where(and(eq(inferencePrices.provider, 'tinfoil'), eq(inferencePrices.model, 'glm-5-3')))
      const usageLogger = { info: mock(), error: mock() }
      const app = buildApp({ usageLogger })

      const response = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          headers: { [inferenceModelHeader]: 'glm-5-3' },
          body: 'opaque-bytes',
        }),
      )

      expect(response.status).toBe(503)
      expect(usageLogger.error).toHaveBeenCalledWith(
        { event: 'inference_price_unavailable', provider: 'tinfoil', model: 'glm-5-3' },
        'Inference price unavailable',
      )
    })

    it.each([
      ['anonymous', true, '5h', 10, 0],
      ['anonymous', true, '7d', 60, 6],
      ['registered', false, '5h', 1_500, 0],
      ['registered', false, '7d', 7_500, 6],
    ] as const)(
      'applies below, exact, and above %s %s quota boundaries before fetch',
      async (accountKind, isAnonymous, window, limitCents, ageHours) => {
        for (const [boundary, spentCents, expectedStatus] of [
          ['below', limitCents - 1, 200],
          ['exact', limitCents, 429],
          ['above', limitCents + 1, 429],
        ] as const) {
          const userId = `glm-${accountKind}-${window}-${boundary}`
          await insertUser(database, userId, isAnonymous)
          await database.insert(inferenceUsage).values({
            id: `${userId}-usage`,
            userId,
            provider: 'tinfoil',
            model: 'glm-5-2',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costNanoUsd: BigInt(spentCents) * 10_000_000n,
            createdAt: new Date(Date.now() - ageHours * 60 * 60 * 1_000),
          })
          const app = buildApp({ auth: createMockAuth(userId, isAnonymous) })
          const fetchCallsBefore = mockFetch.mock.calls.length

          const response = await app.handle(
            new Request('http://localhost/tinfoil/v1/chat/completions', {
              method: 'POST',
              body: 'opaque-bytes',
            }),
          )

          expect(response.status, boundary).toBe(expectedStatus)
          expect(mockFetch.mock.calls.length, boundary).toBe(
            expectedStatus === 200 ? fetchCallsBefore + 1 : fetchCallsBefore,
          )
          if (expectedStatus === 429) {
            expect(await response.json(), boundary).toEqual({
              error: { code: 'INFERENCE_QUOTA_EXCEEDED', window },
            })
          } else {
            await response.arrayBuffer()
          }
        }
      },
    )

    it('gives the five-hour window precedence when both quotas are exhausted', async () => {
      const userId = 'glm-both-windows'
      await insertUser(database, userId, false)
      await database.insert(inferenceUsage).values({
        id: 'glm-both-windows-usage',
        userId,
        provider: 'tinfoil',
        model: 'glm-5-2',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costNanoUsd: 75_000_000_000n,
      })

      const response = await buildApp({ auth: createMockAuth(userId, false) }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      expect(response.status).toBe(429)
      expect(await response.json()).toEqual({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([300, 400, 429, 500])(
      'charges and logs nothing for upstream status %s without a report',
      async (status) => {
        const userId = `rejected-${status}`
        await insertUser(database, userId, false)
        const entries: Array<Parameters<InferenceLogger['info']>[0]> = []
        mockFetch.mockResolvedValueOnce(new Response('upstream failure', { status }))
        const response = await buildApp({
          auth: createMockAuth(userId, false),
          usageLogger: { info: (context) => entries.push(context) },
        }).handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', {
            method: 'POST',
            body: 'opaque-bytes',
          }),
        )

        expect(response.status).toBe(status)
        await response.arrayBuffer()
        await Bun.sleep(20)
        expect(entries).toEqual([])
        expect(await readLedger(database, userId, 0)).toEqual([])
      },
    )

    it('charges a rejected request that still carries a usage report', async () => {
      const userId = 'rejected-with-report'
      await insertUser(database, userId, false)
      mockFetch.mockResolvedValueOnce(
        new Response('upstream failure', { status: 400, headers: { [tinfoilUsageMetricsHeader]: usageReport } }),
      )

      const response = await buildApp({ auth: createMockAuth(userId, false) }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )
      await response.arrayBuffer()

      expect(await readLedger(database, userId)).toEqual([expect.objectContaining(usageCounts)])
    })

    it('charges at the admission price when the current price changes during fetch', async () => {
      const userId = 'price-snapshot'
      await insertUser(database, userId, false)
      const fetchStarted = Promise.withResolvers<void>()
      const upstreamResponse = Promise.withResolvers<Response>()
      const fetchFn: TinfoilFetch = async () => {
        fetchStarted.resolve()
        return upstreamResponse.promise
      }
      const responsePromise = buildApp({ auth: createMockAuth(userId, false), fetchFn }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )
      await fetchStarted.promise
      await database
        .update(inferencePrices)
        .set({ inputNanoUsdPerToken: 9_999n, outputNanoUsdPerToken: 8_888n })
        .where(and(eq(inferencePrices.provider, 'tinfoil'), eq(inferencePrices.model, 'glm-5-3')))
      upstreamResponse.resolve(makeOkResponse('ok', { [tinfoilUsageMetricsHeader]: usageReport }))

      const response = await responsePromise
      await response.arrayBuffer()
      expect(await readLedger(database, userId)).toEqual([
        expect.objectContaining({ costNanoUsd: 1_000n * 1_800n + 100n * 5_750n }),
      ])
    })

    it('still charges when the usage logger throws, without altering the opaque response', async () => {
      const userId = 'throwing-logger'
      await insertUser(database, userId, false)
      mockFetch.mockResolvedValueOnce(makeOkResponse('ok', { [tinfoilUsageMetricsHeader]: usageReport }))
      const response = await buildApp({
        auth: createMockAuth(userId, false),
        usageLogger: {
          info: () => {
            throw new Error('usage logger unavailable')
          },
        },
      }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('ok')
      expect(await readLedger(database, userId)).toEqual([expect.objectContaining(usageCounts)])
    })
  })

  describe('upstream error telemetry', () => {
    const statusCases = [
      { status: 404, errorKind: 'bad_request' },
      { status: 422, errorKind: 'bad_request' },
      { status: 429, errorKind: 'rate_limit' },
      { status: 401, errorKind: 'auth' },
      { status: 500, errorKind: 'upstream_error' },
    ] as const

    for (const { status, errorKind } of statusCases) {
      it(`captures status ${status} as ${errorKind}`, async () => {
        const captureInferenceErrorMock = mock(() => {})
        mockFetch.mockResolvedValueOnce(new Response('enclave error', { status }))
        const app = buildApp({ captureInferenceErrorFn: captureInferenceErrorMock })

        const res = await drain(
          await app.handle(
            new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'sealed' }),
          ),
        )

        expect(res.status).toBe(status)
        expect(captureInferenceErrorMock).toHaveBeenCalledWith({
          provider: 'tinfoil',
          status,
          errorKind,
        })
      })
    }

    it('captures upstream fetch rejection as a connection failure', async () => {
      const captureInferenceErrorMock = mock(() => {})
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
      const app = buildApp({ captureInferenceErrorFn: captureInferenceErrorMock })

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(res.status).toBe(500)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'tinfoil',
        status: 500,
        errorKind: 'connection',
      })
    })

    it('captures upstream headers timeout as a connection failure', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const upstream = createAbortableFetch()
      const app = buildApp({
        captureInferenceErrorFn: captureInferenceErrorMock,
        fetchFn: upstream.fetchFn,
        upstreamHeadersTimeoutMs: 0,
      })

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(res.status).toBe(504)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'tinfoil',
        status: 504,
        errorKind: 'connection',
      })
    })

    it('does not capture downstream client aborts on an unmetered path', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const upstream = createAbortableFetch()
      const clientController = new AbortController()
      const app = buildApp({
        captureInferenceErrorFn: captureInferenceErrorMock,
        fetchFn: upstream.fetchFn,
      })
      const response = app.handle(
        new Request('http://localhost/tinfoil/v1/audio/speech', {
          method: 'POST',
          body: 'opaque-bytes',
          signal: clientController.signal,
        }),
      )

      await upstream.started
      clientController.abort()
      await response

      expect(captureInferenceErrorMock).not.toHaveBeenCalled()
    })

    it('captures one mid-stream idle timeout', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const firstChunk = new Uint8Array([0x01, 0xff])
      const upstream = createAbortableFetch(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstChunk)
            },
          }),
        ),
      )
      const app = buildApp({
        captureInferenceErrorFn: captureInferenceErrorMock,
        fetchFn: upstream.fetchFn,
        upstreamIdleTimeoutMs: 0,
      })

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))
      const reader = res.body!.getReader()

      expect(await reader.read()).toEqual({ done: false, value: firstChunk })
      await expect(reader.read()).rejects.toThrow(upstreamIdleTimeoutMessage)
      expect(captureInferenceErrorMock).toHaveBeenCalledTimes(1)
      expect(captureInferenceErrorMock).toHaveBeenCalledWith({
        provider: 'tinfoil',
        status: 504,
        errorKind: 'connection',
        phase: 'stream',
      })
    })

    it('does not capture a downstream client abort mid-stream', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const firstChunk = new Uint8Array([0x01, 0xff])
      const upstream = createAbortableFetch(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstChunk)
            },
          }),
        ),
      )
      const clientController = new AbortController()
      const app = buildApp({
        captureInferenceErrorFn: captureInferenceErrorMock,
        fetchFn: upstream.fetchFn,
        upstreamIdleTimeoutMs: 100,
      })
      const res = await app.handle(
        new Request('http://localhost/tinfoil/v1/models', {
          signal: clientController.signal,
        }),
      )
      const reader = res.body!.getReader()

      expect(await reader.read()).toEqual({ done: false, value: firstChunk })
      clientController.abort()
      await upstream.aborted
      await expect(reader.read()).rejects.toThrow()
      expect(captureInferenceErrorMock).not.toHaveBeenCalled()
    })

    it('does not capture 2xx enclave responses', async () => {
      const captureInferenceErrorMock = mock(() => {})
      const app = buildApp({ captureInferenceErrorFn: captureInferenceErrorMock })

      const res = await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'sealed' }),
        ),
      )

      expect(res.status).toBe(200)
      expect(captureInferenceErrorMock).not.toHaveBeenCalled()
    })
  })

  describe('upstream timeouts and aborts', () => {
    it('returns 504 and aborts upstream when response headers time out', async () => {
      const upstream = createAbortableFetch()
      const app = buildApp({
        fetchFn: upstream.fetchFn,
        upstreamHeadersTimeoutMs: 0,
      })

      const res = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      expect(res.status).toBe(504)
      expect(res.headers.get('content-type')).toBe('text/plain')
      const body = await res.text()
      expect(body).toBe(upstreamTimeoutMessage)
      expect(await upstream.aborted).toBeInstanceOf(DOMException)
      expect(body).not.toContain(testApiKey)
    })

    it('errors a stalled response stream and aborts upstream', async () => {
      const firstChunk = new Uint8Array([0x01, 0xff])
      const upstream = createAbortableFetch(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstChunk)
            },
          }),
        ),
      )
      const app = buildApp({
        fetchFn: upstream.fetchFn,
        upstreamIdleTimeoutMs: 0,
      })

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))
      const reader = res.body!.getReader()

      expect(await reader.read()).toEqual({ done: false, value: firstChunk })
      const stalledRead = reader.read()
      await expect(stalledRead).rejects.toThrow(upstreamIdleTimeoutMessage)
      await expect(stalledRead).rejects.not.toThrow(testApiKey)
      expect(await upstream.aborted).toBeInstanceOf(DOMException)
    })

    it('releases a stalled metered stream once its client is gone', async () => {
      const sourceCancelled = Promise.withResolvers<void>()
      // The fake ignores the abort signal, so only the relay releasing its read can cancel this source.
      const fetchFn: TinfoilFetch = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(new Uint8Array([0x01])),
            cancel: () => sourceCancelled.resolve(),
          }),
        )
      const app = buildApp({ fetchFn, upstreamIdleTimeoutMs: 20 })
      await new Promise<void>((resolve) => {
        app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
      })

      try {
        const res = await realFetch(new URL('/tinfoil/v1/chat/completions', app.server!.url), {
          method: 'POST',
          body: 'opaque-bytes',
        })
        const reader = res.body!.getReader()
        expect((await reader.read()).value).toEqual(new Uint8Array([0x01]))
        await expect(reader.read()).rejects.toThrow()
        await sourceCancelled.promise
      } finally {
        await app.stop(true)
      }
    })

    it('cuts off a client that falls too far behind, and still reads the enclave to the end', async () => {
      const userId = 'slow-client'
      await insertUser(database, userId, false)
      const trailers = Promise.withResolvers<Headers | null>()
      const chunks = Array.from({ length: 40 }, () => new Uint8Array(64 * 1024))
      const fetchFn: TinfoilFetch = async () =>
        withTrailers(
          new Response(
            new ReadableStream<Uint8Array>({
              pull: (controller) => {
                const next = chunks.shift()
                if (next === undefined) {
                  controller.close()
                  trailers.resolve(new Headers({ [tinfoilUsageMetricsHeader]: usageReport }))
                  return
                }
                controller.enqueue(next)
              },
            }),
          ),
          trailers.promise,
        )

      const response = await buildApp({ auth: createMockAuth(userId, false), fetchFn }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }),
      )

      expect(await readLedger(database, userId)).toEqual([expect.objectContaining(usageCounts)])
      await expect(response.body!.getReader().read()).rejects.toThrow('fell too far behind')
    })

    it('abruptly closes the socket when a relayed response stalls', async () => {
      const responseChunks = [new Uint8Array([0x01, 0x02]), new Uint8Array([0x03, 0x04])]
      const expectedBytes = new Uint8Array(responseChunks.flatMap((chunk) => [...chunk]))
      const upstream = createAbortableFetch(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of responseChunks) {
                controller.enqueue(chunk)
              }
            },
          }),
        ),
      )
      const app = buildApp({
        fetchFn: upstream.fetchFn,
        upstreamIdleTimeoutMs: 20,
      })
      // Real socket via Elysia's own listen so the route receives the genuine
      // `ctx.server` — hand-wiring `app.server` would bypass the seam under test.
      await new Promise<void>((resolve) => {
        app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
      })

      try {
        const res = await realFetch(new URL('/tinfoil/v1/models', app.server!.url))
        const reader = res.body!.getReader()
        const receivedBytes: number[] = []

        while (receivedBytes.length < expectedBytes.byteLength) {
          const result = await reader.read()
          if (result.done) {
            throw new Error('response ended before relaying both upstream chunks')
          }
          receivedBytes.push(...result.value)
        }

        expect(new Uint8Array(receivedBytes)).toEqual(expectedBytes)
        await expect(reader.read()).rejects.toThrow()
        expect(await upstream.aborted).toBeInstanceOf(DOMException)
      } finally {
        await app.stop(true)
      }
    })

    it('aborts an unmetered upstream request when the client request aborts', async () => {
      const upstream = createAbortableFetch()
      const clientController = new AbortController()
      const app = buildApp({ fetchFn: upstream.fetchFn })
      const response = app.handle(
        new Request('http://localhost/tinfoil/v1/audio/speech', {
          method: 'POST',
          body: 'opaque-bytes',
          signal: clientController.signal,
        }),
      )

      await upstream.started
      clientController.abort()

      expect(await upstream.aborted).toBe(clientController.signal.reason)
      const resolvedResponse = await response
      expect(await resolvedResponse.text()).not.toContain(testApiKey)
    })

    it('keeps a metered chat running when the client aborts, so only its own timeouts end it', async () => {
      const upstream = createAbortableFetch()
      const clientController = new AbortController()
      const app = buildApp({ fetchFn: upstream.fetchFn, upstreamHeadersTimeoutMs: 50 })
      const response = app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
          signal: clientController.signal,
        }),
      )

      const upstreamSignal = await upstream.started
      clientController.abort()
      expect(upstreamSignal.aborted).toBe(false)

      expect(await upstream.aborted).toBeInstanceOf(DOMException)
      expect((await response).status).toBe(504)
    })

    it('keeps a steady response stream alive beyond the headers timeout', async () => {
      const chunks = [new Uint8Array([0x01]), new Uint8Array([0x02]), new Uint8Array([0x03]), new Uint8Array([0x04])]
      const upstream = createAbortableFetch(
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk)
                await new Promise((resolve) => setImmediate(resolve))
              }
              controller.close()
            },
          }),
        ),
      )
      const app = buildApp({
        fetchFn: upstream.fetchFn,
        upstreamHeadersTimeoutMs: 0,
        upstreamIdleTimeoutMs: 50,
      })

      const res = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]))
      await new Promise((resolve) => setImmediate(resolve))
      expect((await upstream.started).aborted).toBeFalse()
    })
  })

  describe('latency instrumentation', () => {
    it('logs and exposes pre-handler, fetch, and upstream-header phases', async () => {
      const entries: Array<{ context: TinfoilProxyLatencyLog; message: string }> = []
      const timestamps = [90, 100, 112, 152]
      const logger: TinfoilProxyLogger = {
        info: (context, message) => entries.push({ context, message }),
      }
      const nowFn = () => {
        const timestamp = timestamps.shift()
        if (timestamp === undefined) {
          throw new Error('Unexpected timing read')
        }
        return timestamp
      }
      const app = buildApp({ logger, nowFn })

      const response = await drain(
        await app.handle(new Request('http://localhost/tinfoil/v1/models?request-secret=do-not-log')),
      )

      expect(entries).toEqual([
        {
          context: {
            event: 'tinfoil_proxy_latency',
            route: '/tinfoil/v1/models',
            status: 200,
            preHandlerMs: 10,
            handlerToUpstreamFetchMs: 12,
            upstreamFetchToHeadersMs: 40,
            handlerToOutcomeMs: 52,
          },
          message: 'Tinfoil proxy latency',
        },
      ])
      expect(response.headers.get('x-proxy-timing')).toBe('pre=10;fetch=12;headers=40')
      expect(response.headers.get('server-timing')).toBe('pre;dur=10, fetch;dur=12, headers;dur=40')
      expect(JSON.stringify(entries)).not.toContain('request-secret')
      expect(JSON.stringify(entries)).not.toContain(testApiKey)
    })

    it('logs one structured line for a request rejected before upstream fetch', async () => {
      const entries: Array<{ context: TinfoilProxyLatencyLog; message: string }> = []
      const timestamps = [5, 10, 13]
      const logger: TinfoilProxyLogger = {
        info: (context, message) => entries.push({ context, message }),
      }
      const app = buildApp({
        apiKey: '',
        logger,
        nowFn: () => timestamps.shift() ?? 0,
      })

      const response = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(response.status).toBe(503)
      expect(entries).toEqual([
        {
          context: {
            event: 'tinfoil_proxy_latency',
            route: '/tinfoil/v1/models',
            status: 503,
            preHandlerMs: 5,
            handlerToUpstreamFetchMs: null,
            upstreamFetchToHeadersMs: null,
            handlerToOutcomeMs: 3,
          },
          message: 'Tinfoil proxy latency',
        },
      ])
    })

    it('logs exactly one 504 line when upstream headers time out', async () => {
      const entries: Array<{ context: TinfoilProxyLatencyLog; message: string }> = []
      const timestamps = [90, 100, 105, 135]
      const upstream = createAbortableFetch()
      const logger: TinfoilProxyLogger = {
        info: (context, message) => entries.push({ context, message }),
      }
      const app = buildApp({
        fetchFn: upstream.fetchFn,
        logger,
        nowFn: () => timestamps.shift() ?? 0,
        upstreamHeadersTimeoutMs: 0,
      })

      const response = await app.handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      expect(response.status).toBe(504)
      expect(response.headers.get('x-proxy-timing')).toBe('pre=10;fetch=5;headers=na')
      expect(response.headers.get('server-timing')).toBe('pre;dur=10, fetch;dur=5')
      expect(entries).toEqual([
        {
          context: {
            event: 'tinfoil_proxy_latency',
            route: '/tinfoil/v1/chat/completions',
            status: 504,
            preHandlerMs: 10,
            handlerToUpstreamFetchMs: 5,
            upstreamFetchToHeadersMs: null,
            handlerToOutcomeMs: 35,
          },
          message: 'Tinfoil proxy latency',
        },
      ])
    })

    it('logs exactly one 499 line when the client aborts an unmetered request before upstream headers', async () => {
      const entries: Array<{ context: TinfoilProxyLatencyLog; message: string }> = []
      const timestamps = [5, 10, 12, 20]
      const upstream = createAbortableFetch()
      const clientController = new AbortController()
      const logger: TinfoilProxyLogger = {
        info: (context, message) => entries.push({ context, message }),
      }
      const app = buildApp({
        fetchFn: upstream.fetchFn,
        logger,
        nowFn: () => timestamps.shift() ?? 0,
      })
      const response = app.handle(
        new Request('http://localhost/tinfoil/v1/audio/speech', {
          method: 'POST',
          body: 'opaque-bytes',
          signal: clientController.signal,
        }),
      )

      await upstream.started
      clientController.abort()
      await response

      expect(entries).toEqual([
        {
          context: {
            event: 'tinfoil_proxy_latency',
            route: '/tinfoil/v1/audio/speech',
            status: 499,
            preHandlerMs: 5,
            handlerToUpstreamFetchMs: 2,
            upstreamFetchToHeadersMs: null,
            handlerToOutcomeMs: 10,
          },
          message: 'Tinfoil proxy latency',
        },
      ])
      expect(entries.some(({ context }) => context.status === 500)).toBeFalse()
    })

    it('logs exactly one 500 line when upstream fetch rejects', async () => {
      const entries: Array<{ context: TinfoilProxyLatencyLog; message: string }> = []
      const timestamps = [5, 10, 12, 20]
      const logger: TinfoilProxyLogger = {
        info: (context, message) => entries.push({ context, message }),
      }
      const fetchFn = (async () => {
        throw new Error('Upstream connection failed')
      }) as unknown as typeof fetch
      const app = buildApp({
        fetchFn,
        logger,
        nowFn: () => timestamps.shift() ?? 0,
      })

      const response = await app.handle(new Request('http://localhost/tinfoil/v1/models'))

      expect(response.status).toBe(500)
      expect(entries).toEqual([
        {
          context: {
            event: 'tinfoil_proxy_latency',
            route: '/tinfoil/v1/models',
            status: 500,
            preHandlerMs: 5,
            handlerToUpstreamFetchMs: 2,
            upstreamFetchToHeadersMs: null,
            handlerToOutcomeMs: 10,
          },
          message: 'Tinfoil proxy latency',
        },
      ])
    })
  })

  describe('through the real trailer transport', () => {
    let enclave: Server
    let enclaveOrigin: string
    let releaseSecondChunk = Promise.withResolvers<void>()
    const enclaveFinished = { count: 0 }

    beforeAll(async () => {
      enclave = createServer(async (request, response) => {
        request.resume()
        response.writeHead(200, { 'Content-Type': 'text/event-stream', Trailer: tinfoilUsageMetricsHeader })
        response.write('first ')
        await releaseSecondChunk.promise
        response.write('second')
        response.addTrailers({ [tinfoilUsageMetricsHeader]: usageReport })
        response.end(() => {
          enclaveFinished.count += 1
        })
      })
      await new Promise<void>((resolve) => enclave.listen(0, '127.0.0.1', resolve))
      enclaveOrigin = `http://127.0.0.1:${z.object({ port: z.number() }).parse(enclave.address()).port}`
    })

    afterAll(() => {
      enclave.closeAllConnections()
      enclave.close()
    })

    beforeEach(() => {
      releaseSecondChunk = Promise.withResolvers<void>()
    })

    it('relays a streamed chat and charges it from the HTTP trailer', async () => {
      const userId = 'real-transport-read'
      await insertUser(database, userId, false)
      releaseSecondChunk.resolve()

      const response = await buildApp({
        auth: createMockAuth(userId, false),
        fetchFn: fetchWithTrailers,
        enclaveUrl: enclaveOrigin,
      }).handle(new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'sealed' }))

      expect(await response.text()).toBe('first second')
      expect(await readLedger(database, userId)).toEqual([expect.objectContaining(usageCounts)])
    })

    it('finishes the enclave stream and charges it after the client stops reading', async () => {
      const userId = 'real-transport-stop'
      await insertUser(database, userId, false)
      const finishedBefore = enclaveFinished.count

      const response = await buildApp({
        auth: createMockAuth(userId, false),
        fetchFn: fetchWithTrailers,
        enclaveUrl: enclaveOrigin,
      }).handle(new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'sealed' }))
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first ')
      await reader.cancel()
      releaseSecondChunk.resolve()

      expect(await readLedger(database, userId)).toEqual([expect.objectContaining(usageCounts)])
      expect(enclaveFinished.count).toBe(finishedBefore + 1)
    })
  })

  describe('upstream URL derivation', () => {
    it('applies the configured API path prefix to the ATC-assigned enclave origin', async () => {
      const assignedEnclaveUrl = 'https://router.inf6.tinfoil.sh'
      const upstreamOriginStore = createTinfoilUpstreamOriginStore()
      const app = buildApp({ enclaveUrl: 'https://inference.tinfoil.sh/v1', upstreamOriginStore })

      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/chat/completions?stream=true', {
            method: 'POST',
            headers: { 'X-Tinfoil-Enclave-Url': assignedEnclaveUrl },
            body: 'opaque-bytes',
          }),
        ),
      )

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${assignedEnclaveUrl}/v1/chat/completions?stream=true`)
      expect(upstreamOriginStore.get('https://inference.tinfoil.sh/v1')).toBe(assignedEnclaveUrl)

      const keepWarmFetch = mock(() => Promise.resolve(makeOkResponse()))
      await configureTinfoil({ url: 'https://inference.tinfoil.sh/v1', key: testApiKey })
      const keepWarm = createTinfoilKeepWarm(database, {
        fetchFn: keepWarmFetch as unknown as typeof fetch,
        intervalMs: 100,
        logger: { debug: () => undefined, warn: () => undefined },
        upstreamOriginStore,
      })
      await keepWarm.start()
      for (let attempt = 0; attempt < 200 && keepWarmFetch.mock.calls.length === 0; attempt++) {
        await Bun.sleep(1)
      }
      keepWarm.stop()

      expect(keepWarmFetch).toHaveBeenCalledWith(
        `${assignedEnclaveUrl}/v1/models`,
        expect.objectContaining({ method: 'GET' }),
      )
    })

    it('avoids a double slash when the assigned enclave origin has a trailing slash', async () => {
      const assignedEnclaveUrl = 'https://router.inf6.tinfoil.sh'
      const app = buildApp({ enclaveUrl: 'https://inference.tinfoil.sh/v1' })

      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/chat/completions', {
            method: 'POST',
            headers: { 'X-Tinfoil-Enclave-Url': `${assignedEnclaveUrl}/` },
            body: 'opaque-bytes',
          }),
        ),
      )

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${assignedEnclaveUrl}/v1/chat/completions`)
    })

    it('does not add a path prefix when the configured enclave URL has none', async () => {
      const assignedEnclaveUrl = 'https://router.inf6.tinfoil.sh'
      const app = buildApp({ enclaveUrl: 'https://inference.tinfoil.sh' })

      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/models', { headers: { 'X-Tinfoil-Enclave-Url': assignedEnclaveUrl } }),
        ),
      )

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${assignedEnclaveUrl}/models`)
    })

    it.each(['https://sub.tinfoil.sh', 'https://tinfoil.sh'])(
      'accepts allowlisted assigned enclave URL %s',
      async (assignedEnclaveUrl) => {
        const app = buildApp()

        const response = await app.handle(
          new Request('http://localhost/tinfoil/v1/models', {
            headers: { 'X-Tinfoil-Enclave-Url': assignedEnclaveUrl },
          }),
        )

        expect(response.status).toBe(200)
        await drain(response)
        const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
        expect(calledUrl).toBe(`${assignedEnclaveUrl}/v1/models`)
      },
    )

    it.each(['http://inference.tinfoil.sh', 'https://evil-tinfoil.sh', 'https://tinfoil.sh.evil.com'])(
      'rejects non-allowlisted assigned enclave URL %s',
      async (assignedEnclaveUrl) => {
        const app = buildApp()

        const response = await app.handle(
          new Request('http://localhost/tinfoil/v1/models', {
            headers: { 'X-Tinfoil-Enclave-Url': assignedEnclaveUrl },
          }),
        )

        expect(response.status).toBe(400)
        expect(response.headers.get('content-type')).toBe('text/plain')
        expect(response.headers.get('x-proxy-timing')).not.toBeNull()
        expect(await response.text()).toContain('Invalid X-Tinfoil-Enclave-Url')
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('uses the configured enclave URL when no assignment header is provided', async () => {
      const fallbackEnclaveUrl = 'https://fallback.tinfoil.sh/v1'
      const app = buildApp({ enclaveUrl: fallbackEnclaveUrl })

      await drain(await app.handle(new Request('http://localhost/tinfoil/models')))

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${fallbackEnclaveUrl}/models`)
    })

    it('derives the upstream path from the wildcard, not the outer mount prefix', async () => {
      // Mount at a non-default outer prefix to prove the path comes from the wildcard.
      const app = new Elysia({ prefix: '/v2/alt' }).use(
        createTinfoilRoutes({
          auth: mockAuth,
          database,
          fetchFn: mockFetch as unknown as typeof fetch,
          apiKey: testApiKey,
          enclaveUrl,
        }),
      )

      await drain(
        await app.handle(
          new Request('http://localhost/v2/alt/tinfoil/v1/chat/completions?stream=true', {
            method: 'POST',
            body: 'opaque-bytes',
          }),
        ),
      )

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${enclaveUrl}/v1/chat/completions?stream=true`)
    })

    it('strips trailing slash on the enclave URL before composing the upstream URL', async () => {
      const app = buildApp({ enclaveUrl: `${enclaveUrl}/` })
      await drain(await app.handle(new Request('http://localhost/tinfoil/v1/models', { method: 'GET' })))

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe(`${enclaveUrl}/v1/models`)
    })

    it('composes the upstream URL correctly when the enclave URL carries the /v1 API prefix', async () => {
      // Production wiring: TINFOIL_ENCLAVE_URL=https://inference.tinfoil.sh/v1,
      // and the SDK builds the request URL without an inner /v1 (its baseURL is
      // already <cloudUrl>/tinfoil, where cloudUrl ends in /v1).
      const app = buildApp({ enclaveUrl: 'https://inference.tinfoil.sh/v1' })
      await drain(
        await app.handle(
          new Request('http://localhost/tinfoil/chat/completions', {
            method: 'POST',
            body: 'opaque-bytes',
          }),
        ),
      )

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(calledUrl).toBe('https://inference.tinfoil.sh/v1/chat/completions')
    })
  })

  describe('authentication', () => {
    it('returns 401 when the session is null', async () => {
      const app = buildApp({ auth: mockAuthUnauthenticated })
      const res = await drain(await app.handle(new Request('http://localhost/tinfoil/v1/models', { method: 'GET' })))

      expect(res.status).toBe(401)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('sanitizes an internal authentication error without exposing its raw message', async () => {
      const response = await buildApp({
        auth: createThrowingAuth(new Error('sensitive auth provider internals')),
      }).handle(new Request('http://localhost/tinfoil/v1/chat/completions', { method: 'POST', body: 'opaque-bytes' }))

      expect(response.status).toBe(500)
      expect(await response.text()).toBe('{"success":false,"data":null,"error":"Internal Server Error"}')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('returns 401 before managed policy for an unauthenticated exact chat request', async () => {
      const { countingDatabase, policySelects } = createCountingDatabase()
      const response = await buildApp({ auth: mockAuthUnauthenticated, database: countingDatabase }).handle(
        new Request('http://localhost/tinfoil/v1/chat/completions', {
          method: 'POST',
          body: 'opaque-bytes',
        }),
      )

      expect(response.status).toBe(401)
      expect(policySelects.count).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
