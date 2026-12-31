/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user } from '@/db/auth-schema'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { orgModel, orgProviderConnection } from '@/db/schema'
import { createOrgProviderConnection, deleteOrgProviderConnection } from '@/org/connections'
import { createTestDb } from '@/test-utils/db'
import { seedManagedModels } from '@/test-utils/deployment-connections'
import { createMockAuth, mockAuth } from '@/test-utils/mock-auth'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import OpenAI from 'openai'
import { createInferenceRoutes } from './routes'
import { calculateMaxInferenceCost, loadInferencePrice } from './usage-ledger'

type TestDatabase = Awaited<ReturnType<typeof createTestDb>>['db']

const opusOutputLimit = 128_000

describe('model resolution on the chat routes', () => {
  let database: TestDatabase
  let cleanup: () => Promise<void>
  const create = mock(() => Promise.resolve({ [Symbol.asyncIterator]: async function* () {} }))
  const getClient = mock(() => ({
    client: Object.assign(new OpenAI({ apiKey: 'test' }), { chat: { completions: { create } } }),
    provider: 'anthropic' as const,
  }))

  const buildApp = (auth = mockAuth) =>
    new Elysia().use(createInferenceRoutes({ auth, database, getClient, captureInferenceErrorFn: () => {} }))

  const complete = (app: ReturnType<typeof buildApp>, model: string) =>
    app.handle(
      new Request('http://localhost/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Hello' }] }),
      }),
    )

  const insertUser = (id: string, isAnonymous: boolean) =>
    database.insert(user).values({ id, name: id, email: `${id}@example.com`, emailVerified: !isAnonymous, isAnonymous })

  beforeEach(async () => {
    const testDb = await createTestDb()
    database = testDb.db
    cleanup = testDb.cleanup
    create.mockClear()
    getClient.mockClear()
    await insertUser('test-user', false)
    await seedManagedModels(database)
  })

  afterEach(async () => {
    await cleanup()
  })

  it.each(['no-such-model', 'glm-5-3', 'glm-5-2'])(
    'answers %s, which these routes never served, as the unknown model it has always been',
    async (model) => {
      const response = await complete(buildApp(), model)
      expect(response.status).toBe(500)
      expect(create).not.toHaveBeenCalled()
      expect(await database.select().from(inferenceUsage)).toEqual([])
    },
  )

  it('holds the model output limit, with the context window as the prompt, for a content-sized request', async () => {
    const response = await complete(buildApp(), 'opus-5-5')
    expect(response.status).toBe(200)
    await response.text()
    const price = await loadInferencePrice(database, { provider: 'anthropic', model: 'claude-opus-5-5' })
    const [usage] = await database.select().from(inferenceUsage)
    // Nothing reported, so the hold stays at what admission charged: a short text bounds the prompt.
    expect(usage.costNanoUsd).toBeLessThanOrEqual(calculateMaxInferenceCost(price!, 1_000_000, opusOutputLimit))
    expect(usage.costNanoUsd).toBeGreaterThanOrEqual(calculateMaxInferenceCost(price!, 0, opusOutputLimit))
  })

  it('answers a members-only model to nobody who is anonymous, and a model for everyone to all', async () => {
    await insertUser('anon', true)
    await database.update(orgModel).set({ visibility: 'members' }).where(eq(orgModel.catalogModel, 'opus-5-5'))
    const anonymous = buildApp(createMockAuth('anon', true))
    const refused = await complete(anonymous, 'opus-5-5')
    expect(refused.status).toBe(404)
    expect(await refused.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
    expect(create).not.toHaveBeenCalled()

    await database.update(orgModel).set({ visibility: 'everyone' }).where(eq(orgModel.catalogModel, 'opus-5-5'))
    expect((await complete(anonymous, 'opus-5-5')).status).toBe(200)
  })

  it('refuses a seeded model that the admin turned off, before any hold', async () => {
    await database.update(orgModel).set({ enabled: false }).where(eq(orgModel.catalogModel, 'opus-5-5'))
    const response = await complete(buildApp(), 'opus-5-5')
    expect(response.status).toBe(404)
    expect(await database.select().from(inferenceUsage)).toEqual([])
  })

  it('answers a seeded model 404 while its connection is removed, and again once it is added back, with no restart', async () => {
    const [connection] = await database
      .select()
      .from(orgProviderConnection)
      .where(eq(orgProviderConnection.provider, 'anthropic'))
    await deleteOrgProviderConnection(database, { id: connection.id, actorId: 'test-user' })
    const app = buildApp()
    const removed = await complete(app, 'opus-5-5')
    expect(removed.status).toBe(404)
    expect(await removed.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
    expect(create).not.toHaveBeenCalled()

    const restored = await createOrgProviderConnection(database, {
      provider: 'anthropic',
      name: 'Anthropic',
      url: connection.url,
      apiKey: 'sk-test-added-back-0123',
      actorId: 'test-user',
    })
    expect(restored.id).toBe(connection.id)
    expect((await complete(app, 'opus-5-5')).status).toBe(200)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('still enforces the quota for a model priced at zero', async () => {
    await setUsageQuotas(database, { registeredFiveHourCents: 1_500 })
    await database
      .update(inferencePrices)
      .set({ inputNanoUsdPerToken: 0n, outputNanoUsdPerToken: 0n, cacheReadNanoUsdPerToken: 0n })
      .where(eq(inferencePrices.model, 'claude-opus-5-5'))
    await database.insert(inferenceUsage).values({
      id: 'spent',
      userId: 'test-user',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costNanoUsd: 15_000_000_000n,
    })
    const response = await complete(buildApp(), 'opus-5-5')
    expect(response.status).toBe(429)
    expect(create).not.toHaveBeenCalled()
  })
})
