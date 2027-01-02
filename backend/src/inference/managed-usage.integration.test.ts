/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { createHostedAgentRoutes } from '@/hosted-agent/routes'
import { createApp } from '@/index'
import { connectionsFrom, seedManagedModels } from '@/test-utils/deployment-connections'
import { createTestSettings } from '@/test-utils/settings'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { clearSettingsCache } from '@/config/settings'
import { session as sessionTable, user as userTable } from '@/db/auth-schema'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { createInferenceRoutes } from '@/inference/routes'
import { signTestToken } from '@/test-utils/auth-token'
import { getSharedIsolatedTestDb } from '@/test-utils/db'
import { realFetch } from '@/test-utils/real-fetch'
import { createTinfoilRoutes } from '@/tinfoil/routes'
import { inferenceModelHeader } from '@shared/inference-usage'
import { expect, it } from 'bun:test'
import { asc, eq, inArray } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { createHmac } from 'node:crypto'
import { z } from 'zod'

type TokenCounts = Readonly<{ promptTokens: number; completionTokens: number; totalTokens: number }>
const directProviderBodySchema = z.object({
  model: z.string(),
  stream: z.literal(true),
  stream_options: z.object({ include_usage: z.literal(true) }),
})
type DirectProviderBody = z.infer<typeof directProviderBodySchema>
type ProviderCall = Readonly<{
  url: string
  method: string
  bodyBytes: Uint8Array
  bodyJson: DirectProviderBody | null
}>

// Official canonical SKU prices verified 2026-08-25.
// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
// Canonical Anthropic model: https://platform.claude.com/docs/en/about-claude/models/overview
// Tinfoil prices: https://tinfoil.sh/pricing
// Canonical Tinfoil catalog: https://api.tinfoil.sh/api/config/models?paid=true
const officialPriceOracle = {
  'tinfoil/deepseek-v4-flash': {
    inputNanoUsdPerToken: 300n,
    outputNanoUsdPerToken: 700n,
    cacheReadNanoUsdPerToken: null,
  },
  'anthropic/claude-opus-5': {
    inputNanoUsdPerToken: 5_000n,
    outputNanoUsdPerToken: 25_000n,
    cacheReadNanoUsdPerToken: null,
  },
  'tinfoil/glm-5-2': { inputNanoUsdPerToken: 1_500n, outputNanoUsdPerToken: 5_250n, cacheReadNanoUsdPerToken: null },
  'tinfoil/glm-5-3': { inputNanoUsdPerToken: 1_800n, outputNanoUsdPerToken: 5_750n, cacheReadNanoUsdPerToken: 450n },
  'tinfoil/deepseek-v4-1-flash': {
    inputNanoUsdPerToken: 600n,
    outputNanoUsdPerToken: 1_450n,
    cacheReadNanoUsdPerToken: 10n,
  },
  'tinfoil/kimi-k3-1-pro': {
    inputNanoUsdPerToken: 4_000n,
    outputNanoUsdPerToken: 20_000n,
    cacheReadNanoUsdPerToken: 400n,
  },
  'fireworks/glm-5p3': { inputNanoUsdPerToken: 1_400n, outputNanoUsdPerToken: 4_400n, cacheReadNanoUsdPerToken: 260n },
  'fireworks/minimax-m3': { inputNanoUsdPerToken: 300n, outputNanoUsdPerToken: 1_200n, cacheReadNanoUsdPerToken: 60n },
} as const

const deepseekCounts = { promptTokens: 10_000, completionTokens: 10_000, totalTokens: 20_000 } as const
const opusCounts = { promptTokens: 5_000, completionTokens: 1_000, totalTokens: 6_000 } as const
const glmCounts = { promptTokens: 10_000, completionTokens: 5_000, totalTokens: 15_000 } as const
const betterAuthSecret = 'managed-usage-better-auth-secret-1234567890'
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Sign a raw session token exactly as Better Auth's bearer plugin expects. */
const signBearerToken = (token: string): string =>
  `${token}.${createHmac('sha256', betterAuthSecret).update(token).digest('base64')}`

/** Build raw OpenAI-compatible SSE with ordinary chunks, final usage, and provider termination. */
const createOpenAiSse = (id: string, model: string, counts: TokenCounts): string =>
  [
    {
      id,
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture ' }, finish_reason: null }],
    },
    {
      id,
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta: { content: 'response' }, finish_reason: 'stop' }],
    },
    {
      id,
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [],
      usage: {
        prompt_tokens: counts.promptTokens,
        completion_tokens: counts.completionTokens,
        total_tokens: counts.totalTokens,
      },
    },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('') + 'data: [DONE]\n\n'

it('preserves one anonymous web-session quota across direct, confidential and hosted transports', async () => {
  const { client, db: database } = await getSharedIsolatedTestDb()
  const suffix = crypto.randomUUID()
  const userId = `managed-usage-user-${suffix}`
  const otherUserId = `managed-usage-other-${suffix}`
  const sessionToken = `managed-usage-session-${suffix}`
  const signedBearerToken = signBearerToken(sessionToken)
  const sessionId = `managed-usage-session-row-${suffix}`
  const opaqueTinfoilOrigin = 'https://opaque-managed-fixture.tinfoil.sh/v1'
  const providerCalls: ProviderCall[] = []
  const glmRequestBytes = Uint8Array.from([0, 17, 34, 51, 68, 85, 102, 119, 136, 153, 170, 187, 204, 221, 238, 255])
  const glmResponseBytes = Uint8Array.from([255, 238, 221, 204, 187, 170, 153, 136, 119, 102, 85, 68, 51, 34, 17, 0])
  const originalEnvironment = {
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    POSTHOG_API_KEY: process.env.POSTHOG_API_KEY,
  }

  process.env.BETTER_AUTH_SECRET = betterAuthSecret
  delete process.env.POSTHOG_API_KEY
  clearSettingsCache()

  try {
    try {
      const now = new Date()
      await database.insert(userTable).values([
        {
          id: userId,
          name: 'Managed Usage Anonymous User',
          email: `${userId}@example.test`,
          emailVerified: false,
          isAnonymous: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: otherUserId,
          name: 'Managed Usage Other User',
          email: `${otherUserId}@example.test`,
          emailVerified: false,
          isAnonymous: true,
          createdAt: now,
          updatedAt: now,
        },
      ])
      await database.insert(sessionTable).values({
        id: sessionId,
        token: sessionToken,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1_000),
        userId,
        createdAt: now,
        updatedAt: now,
      })
      await database.insert(inferenceUsage).values({
        id: `managed-usage-other-spend-${suffix}`,
        userId: otherUserId,
        provider: 'tinfoil',
        model: 'deepseek-v4-flash',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costNanoUsd: 100_000_000n,
      })

      const fetchFixture: typeof fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const request = input instanceof Request ? input.clone() : new Request(input, init)
          const bodyReader = request.clone()
          const bodyBytes = new Uint8Array(await request.arrayBuffer())
          const isOpaqueRequest = request.url === `${opaqueTinfoilOrigin}/chat/completions`
          const bodyText = !isOpaqueRequest
            ? bodyReader.headers.get('content-encoding') === 'gzip' && bodyReader.body
              ? await new Response(bodyReader.body.pipeThrough(new DecompressionStream('gzip'))).text()
              : new TextDecoder().decode(bodyBytes)
            : null
          const bodyJson = bodyText === null ? null : directProviderBodySchema.parse(JSON.parse(bodyText))
          providerCalls.push({ url: request.url, method: request.method, bodyBytes, bodyJson })

          if (request.url === 'https://api.anthropic.com/v1/chat/completions') {
            return new Response(createOpenAiSse('chatcmpl-opus', 'claude-opus-5-5', opusCounts), {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            })
          }
          if (isOpaqueRequest) {
            const counts = request.headers.get('X-Tinfoil-Model') === 'deepseek-v4-flash' ? deepseekCounts : glmCounts
            return new Response(glmResponseBytes.slice().buffer, {
              status: 200,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Ehbp-Response-Nonce': 'fixture-nonce',
                'X-Tinfoil-Usage-Metrics': `prompt=${counts.promptTokens},completion=${counts.completionTokens},total=${counts.totalTokens}`,
              },
            })
          }
          throw new Error(`Unexpected managed provider request: ${request.method} ${request.url}`)
        },
        { preconnect: () => undefined },
      )

      await setUsageQuotas(database, { anonymousFiveHourCents: 10, anonymousSevenDayCents: 60 })
      await seedManagedModels(database)
      const auth = createAuth(database)
      const deploymentConnections = connectionsFrom({ anthropic: { key: 'managed-usage-anthropic-fixture-key' } })
      const app = new Elysia({ prefix: '/v1' })
        .use(
          createHostedAgentRoutes({
            auth,
            database,
            deploymentConnections,
            fetchFn: fetchFixture,
            settings: createTestSettings({ agentEnabled: true, agentModel: 'claude-opus-5-5' }),
          }),
        )
        .use(
          createTinfoilRoutes({
            auth,
            database,
            fetchFn: fetchFixture,
            apiKey: 'opaque-managed-fixture-key',
            enclaveUrl: opaqueTinfoilOrigin,
          }),
        )
        .use(
          createInferenceRoutes({
            auth,
            database,
            fetchFn: fetchFixture,
            isPostHogConfiguredFn: () => false,
            deploymentConnections,
          }),
        )
      const authenticatedJsonHeaders = {
        Authorization: `Bearer ${signedBearerToken}`,
        'Content-Type': 'application/json',
      }
      /**
       * The Tinfoil route settles its hold after it returns the response headers, so wait for that before the next
       * admission.
       */
      const waitForUsageRows = async (expected: number) => {
        const deadline = Date.now() + 2_000
        const count = async () =>
          (await database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))).filter(
            ({ settled }) => settled,
          ).length
        for (let rows = await count(); rows < expected && Date.now() < deadline; rows = await count()) {
          await Bun.sleep(5)
        }
      }
      const wallClockStartedAt = new Date()
      const [{ recordedAt: databaseStartedAt }] = (
        await client.query<{ recordedAt: Date }>('select now() as "recordedAt"')
      ).rows

      const deepseekResponse = await app.handle(
        new Request('http://localhost/v1/tinfoil/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${signedBearerToken}`, [inferenceModelHeader]: 'deepseek-v4-flash' },
          body: glmRequestBytes.slice().buffer,
        }),
      )
      expect(deepseekResponse.status).toBe(200)
      expect(new Uint8Array(await deepseekResponse.arrayBuffer())).toEqual(glmResponseBytes)
      await waitForUsageRows(1)

      const opusResponse = await app.handle(
        new Request('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: authenticatedJsonHeaders,
          body: JSON.stringify({
            model: 'opus-5-5',
            messages: [{ role: 'user', content: 'opus fixture' }],
            stream: true,
            stream_options: { include_usage: false, client_value: 'ignored' },
          }),
        }),
      )
      const opusBody = await opusResponse.text()
      expect(opusResponse.status).toBe(200)
      expect(opusBody).toContain('data: [DONE]\n\n')

      const glmResponse = await app.handle(
        new Request('http://localhost/v1/tinfoil/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${signedBearerToken}`,
            'Content-Type': 'application/octet-stream',
            'X-Client-Model': 'client-metadata-cannot-select-the-managed-model',
          },
          body: glmRequestBytes.slice().buffer,
        }),
      )
      const receivedGlmBytes = new Uint8Array(await glmResponse.arrayBuffer())
      expect(glmResponse.status).toBe(200)
      expect(glmResponse.headers.has('Trailer')).toBe(false)
      expect(receivedGlmBytes).toEqual(glmResponseBytes)
      await waitForUsageRows(3)

      const fourthResponse = await app.handle(
        new Request('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: authenticatedJsonHeaders,
          body: JSON.stringify({
            model: 'opus-5-5',
            messages: [{ role: 'user', content: 'must be rejected before transport' }],
            stream: true,
          }),
        }),
      )
      expect(fourthResponse.status).toBe(429)
      expect(await fourthResponse.json()).toEqual({
        error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' },
      })
      const hosted = await app.handle(
        new Request('http://localhost/v1/agent/chat', {
          method: 'POST',
          headers: authenticatedJsonHeaders,
          body: JSON.stringify({
            id: 'chat-1',
            trigger: 'submit-message',
            messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
          }),
        }),
      )
      expect(hosted.status).toBe(429)
      expect(await hosted.json()).toEqual({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } })
      expect(providerCalls).toHaveLength(3)

      const [{ recordedAt: databaseFinishedAt }] = (
        await client.query<{ recordedAt: Date }>('select now() as "recordedAt"')
      ).rows
      const wallClockFinishedAt = new Date()
      const usageRows = await database
        .select()
        .from(inferenceUsage)
        .where(eq(inferenceUsage.userId, userId))
        .orderBy(asc(inferenceUsage.provider), asc(inferenceUsage.model))

      expect(usageRows).toHaveLength(3)
      expect(
        usageRows.map(({ provider, model, promptTokens, completionTokens, totalTokens, costNanoUsd }) => ({
          provider,
          model,
          promptTokens,
          completionTokens,
          totalTokens,
          costNanoUsd,
        })),
      ).toEqual([
        {
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          ...opusCounts,
          costNanoUsd: 50_000_000n,
        },
        {
          provider: 'tinfoil',
          model: 'deepseek-v4-flash',
          ...deepseekCounts,
          costNanoUsd: 10_000_000n,
        },
        {
          provider: 'tinfoil',
          model: 'glm-5-3',
          ...glmCounts,
          costNanoUsd: 46_750_000n,
        },
      ])
      expect(usageRows.every(({ id }) => uuidV4Pattern.test(id))).toBe(true)
      expect(new Set(usageRows.map(({ id }) => id)).size).toBe(3)
      const intervalStartedAt = Math.min(wallClockStartedAt.getTime(), databaseStartedAt.getTime())
      const intervalFinishedAt = Math.max(wallClockFinishedAt.getTime(), databaseFinishedAt.getTime())
      expect(
        usageRows.every(({ createdAt }) => {
          const createdAtMs = createdAt.getTime()
          return createdAtMs >= intervalStartedAt && createdAtMs <= intervalFinishedAt
        }),
      ).toBe(true)

      const priceRows = await database
        .select()
        .from(inferencePrices)
        .orderBy(asc(inferencePrices.provider), asc(inferencePrices.model))
      expect(
        priceRows.map(({ provider, model, inputNanoUsdPerToken, outputNanoUsdPerToken, cacheReadNanoUsdPerToken }) => ({
          provider,
          model,
          inputNanoUsdPerToken,
          outputNanoUsdPerToken,
          cacheReadNanoUsdPerToken,
        })),
      ).toEqual([
        { provider: 'anthropic', model: 'claude-opus-5', ...officialPriceOracle['anthropic/claude-opus-5'] },
        { provider: 'anthropic', model: 'claude-opus-5-5', ...officialPriceOracle['anthropic/claude-opus-5'] },
        {
          provider: 'fireworks',
          model: 'accounts/fireworks/models/glm-5p3',
          ...officialPriceOracle['fireworks/glm-5p3'],
        },
        {
          provider: 'fireworks',
          model: 'accounts/fireworks/models/minimax-m3',
          ...officialPriceOracle['fireworks/minimax-m3'],
        },
        {
          provider: 'tinfoil',
          model: 'deepseek-v4-1-flash',
          ...officialPriceOracle['tinfoil/deepseek-v4-1-flash'],
        },
        {
          provider: 'tinfoil',
          model: 'deepseek-v4-flash',
          ...officialPriceOracle['tinfoil/deepseek-v4-flash'],
        },
        { provider: 'tinfoil', model: 'glm-5-2', ...officialPriceOracle['tinfoil/glm-5-2'] },
        { provider: 'tinfoil', model: 'glm-5-3', ...officialPriceOracle['tinfoil/glm-5-3'] },
        { provider: 'tinfoil', model: 'glm-5-3-flash', ...officialPriceOracle['tinfoil/deepseek-v4-flash'] },
        { provider: 'tinfoil', model: 'kimi-k3-1-pro', ...officialPriceOracle['tinfoil/kimi-k3-1-pro'] },
      ])

      const [{ totalCost }] = (
        await client.query<{ totalCost: string }>(
          'select coalesce(sum(cost_nano_usd), 0)::text as "totalCost" from inference_usage where user_id = $1',
          [userId],
        )
      ).rows
      expect(BigInt(totalCost)).toBe(106_750_000n)
      expect(providerCalls.map(({ url, method }) => ({ url, method }))).toEqual([
        { url: `${opaqueTinfoilOrigin}/chat/completions`, method: 'POST' },
        { url: 'https://api.anthropic.com/v1/chat/completions', method: 'POST' },
        { url: `${opaqueTinfoilOrigin}/chat/completions`, method: 'POST' },
      ])
      expect(providerCalls[0].bodyJson).toBeNull()
      expect(providerCalls[0].bodyBytes).toEqual(glmRequestBytes)
      expect(providerCalls[1].bodyJson).toMatchObject({
        model: 'claude-opus-5-5',
        stream: true,
        stream_options: { include_usage: true },
      })
      expect(providerCalls[2].bodyJson).toBeNull()
      expect(providerCalls[2].bodyBytes).toEqual(glmRequestBytes)

      const otherUserRows = await database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, otherUserId))
      expect(otherUserRows).toHaveLength(1)
      expect(otherUserRows[0].costNanoUsd).toBe(100_000_000n)
    } finally {
      await database.delete(userTable).where(inArray(userTable.id, [userId, otherUserId]))
    }
  } finally {
    await setUsageQuotas(database, { anonymousFiveHourCents: null, anonymousSevenDayCents: null })
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
    clearSettingsCache()
  }
})

it('refuses, over HTTP through the full app, a concurrent request whose hold would pass the quota', async () => {
  const { db: database } = await getSharedIsolatedTestDb()
  const suffix = crypto.randomUUID()
  const userId = `quota-race-user-${suffix}`
  const sessionToken = `quota-race-session-${suffix}`
  const environmentKeys = ['POSTHOG_API_KEY', 'RATE_LIMIT_ENABLED'] as const
  const originalEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]))
  process.env.RATE_LIMIT_ENABLED = 'true'
  delete process.env.POSTHOG_API_KEY
  clearSettingsCache()

  // Six cents at Opus's output rate, so the admitted request lands on the 10-cent limit exactly.
  const sixCentCounts = { promptTokens: 0, completionTokens: 2_400, totalTokens: 2_400 }
  const providerCalls: string[] = []
  const providerGate = Promise.withResolvers<void>()
  const fetchFn: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init)
      if (request.url !== 'https://api.anthropic.com/v1/chat/completions') {
        throw new Error(`Unexpected provider request: ${request.method} ${request.url}`)
      }
      providerCalls.push(request.url)
      await providerGate.promise
      return new Response(createOpenAiSse('chatcmpl-race', 'claude-opus-5-5', sixCentCounts), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
    { preconnect: () => undefined },
  )
  await seedManagedModels(database)
  const app = await createApp({
    database,
    fetchFn,
    deploymentConnections: connectionsFrom({ anthropic: { key: 'quota-race-anthropic-fixture-key' } }),
  })

  try {
    await setUsageQuotas(database, { anonymousFiveHourCents: 10, anonymousSevenDayCents: 60 })
    const now = new Date()
    await database.insert(userTable).values({
      id: userId,
      name: 'Quota Race Anonymous User',
      email: `${userId}@example.test`,
      emailVerified: false,
      isAnonymous: true,
      createdAt: now,
      updatedAt: now,
    })
    await database.insert(sessionTable).values({
      id: `quota-race-session-row-${suffix}`,
      token: sessionToken,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1_000),
      userId,
      createdAt: now,
      updatedAt: now,
    })
    await database.insert(inferenceUsage).values({
      id: `quota-race-prior-spend-${suffix}`,
      userId,
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costNanoUsd: 40_000_000n,
    })

    app.listen({ port: 0, hostname: '127.0.0.1' })
    const chatUrl = `http://127.0.0.1:${app.server!.port}/v1/chat/completions`
    const postChat = () =>
      realFetch(chatUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${signTestToken(sessionToken)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'opus-5-5', messages: [{ role: 'user', content: 'race' }], stream: true }),
      })

    // Both requests run at the same time. The admitted one waits at the provider, so whichever answers first has
    // to be the refusal. Without a hold, both would reach the provider and neither would answer.
    const requests = [postChat(), postChat()]
    const firstAnswer = await Promise.race([...requests, Bun.sleep(3_000).then(() => null)])
    expect(firstAnswer?.status).toBe(429)
    expect(await firstAnswer?.json()).toEqual({ error: { code: 'INFERENCE_REQUEST_IN_PROGRESS' } })
    expect(providerCalls).toHaveLength(1)

    providerGate.resolve()
    const responses = await Promise.all(requests)
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 429])
    const admitted = responses.find(({ status }) => status === 200)
    // The production user rate limit ran in front of the route.
    expect(admitted?.headers.get('RateLimit-Limit')).toBe('60')
    expect(await admitted?.text()).toContain('data: [DONE]')

    const rows = await database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))
    expect(rows.every(({ settled }) => settled)).toBe(true)
    expect(rows.reduce((total, { costNanoUsd }) => total + costNanoUsd, 0n)).toBe(100_000_000n)

    // At the limit exactly, the next request is refused before it reaches the provider.
    const atLimit = await postChat()
    expect(atLimit.status).toBe(429)
    expect(await atLimit.json()).toEqual({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } })
    expect(providerCalls).toHaveLength(1)
  } finally {
    providerGate.resolve()
    await app.stop()
    await database.delete(userTable).where(eq(userTable.id, userId))
    await setUsageQuotas(database, { anonymousFiveHourCents: null, anonymousSevenDayCents: null })
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
    clearSettingsCache()
  }
})
