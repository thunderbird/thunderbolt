/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgProviderConnection, user } from '@/db/schema'
import { calculateMaxInferenceCost, checkManagedInferenceAdmission } from '@/inference/usage-ledger'
import { createTestDb } from '@/test-utils/db'
import { seedManagedModels } from '@/test-utils/deployment-connections'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { fetchConfidentialModelCatalog } from './model-upstream'
import { createOrgModels, resolveModelForCall } from './models'

const actorId = 'admin-1'
const member = { id: actorId, isAnonymous: false }

/** The Tinfoil route's hold: the whole context window at the higher of the two rates. */
const tinfoilHold = (contextWindow: number) => (price: Parameters<typeof calculateMaxInferenceCost>[0]) => {
  const allPrompt = calculateMaxInferenceCost(price, contextWindow, 0)
  const allOutput = calculateMaxInferenceCost(price, 0, contextWindow)
  return allPrompt > allOutput ? allPrompt : allOutput
}

describe('the cost hold on admin Tinfoil models', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    const now = new Date()
    await db.insert(user).values({
      id: actorId,
      name: 'Admin',
      email: 'admin@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    await setUsageQuotas(db, { registeredFiveHourCents: 100, registeredSevenDayCents: 1000 })
    await seedManagedModels(db)
  })

  afterEach(async () => {
    await cleanup()
  })

  it('admits one sealed request at a time for a model whose listing states a tiny window', async () => {
    const catalog = await fetchConfidentialModelCatalog(async () => ({
      baseURL: 'https://enclave.invalid/v1',
      fetch: Object.assign(
        async () =>
          Response.json({
            data: [
              {
                id: 'big-model',
                type: 'chat',
                context_window: 1,
                pricing: { inputTokenPricePer1M: 10, outputTokenPricePer1M: 30 },
              },
            ],
          }),
        { preconnect: globalThis.fetch.preconnect },
      ),
    }))
    // The listing's row is skipped, so the add carries no window and the model gets the fallback one.
    expect(catalog).toEqual({ ok: true, items: [] })
    const [tinfoil] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.provider, 'tinfoil'))
    await createOrgModels(db, {
      providerConnectionId: tinfoil.id,
      models: [{ model: 'big-model', name: 'Big', prices: { input: 10, output: 30 } }],
      actorId,
    })
    const resolved = await resolveModelForCall(
      db,
      { rowId: null, wire: 'big-model', confidential: true },
      member,
      async () => true,
    )
    if (resolved.state !== 'ready') {
      throw new Error(`not ready: ${resolved.state}`)
    }
    const outcomes: string[] = []
    for (let index = 0; index < 5; index++) {
      const result = await checkManagedInferenceAdmission(
        db,
        resolved.identity,
        actorId,
        member.isAnonymous,
        {
          id: crypto.randomUUID(),
          maxCostNanoUsd: tinfoilHold(resolved.contextWindow),
        },
        async () => null,
      )
      outcomes.push(result.outcome)
    }
    expect(outcomes).toEqual(['allowed', ...Array(4).fill('request-in-progress')])
  })
})
