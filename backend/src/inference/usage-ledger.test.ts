/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { user } from '@/db/auth-schema'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { orgMemberQuota, orgUsageLimit, orgUsageQuota } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { loadMemberGroups } from '@/org/access'
import { createTestDb } from '@/test-utils/db'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection, seedScimMembership } from '@/test-utils/org-groups'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { resolve } from 'path'
import { maxPostgresInteger } from '@/db/limits'
import { observeAgentUsage } from './acp-usage'
import {
  agentUsageProvider,
  calculateInferenceCost,
  checkManagedInferenceAdmission,
  decideQuota,
  readInferenceSpend,
  getInferenceQuotaLimits,
  InferenceCostOverflowError,
  InferenceTokenCountOutOfRangeError,
  loadInferencePrice,
  loadMemberUsageLimit,
  memberMonthlyLimitCents,
  recordAgentUsage,
  recordInferenceUsage,
  releaseInferenceHold,
  releaseInferenceHolds,
  retainInferenceHold,
  usageLimitReached,
  type InferenceDatabase,
  type ManagedInferenceIdentity,
  type InferencePrice,
  type InferenceTokenCounts,
  type RecordInferenceUsageInput,
} from './usage-ledger'

type TestDatabase = Awaited<ReturnType<typeof createTestDb>>['db']

const postgresBigintMax = 9_223_372_036_854_775_807n
const oneCentNanoUsd = 10_000_000n
const deepseekIdentity = { provider: 'tinfoil', model: 'deepseek-v4-flash' } as const
const opusIdentity = { provider: 'anthropic', model: 'claude-opus-5-5' } as const
const glmIdentity = { provider: 'tinfoil', model: 'glm-5-2' } as const
const fireworksGlmIdentity = { provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3' } as const
const fireworksMinimaxIdentity = { provider: 'fireworks', model: 'accounts/fireworks/models/minimax-m3' } as const

const insertUser = async (database: TestDatabase, id: string, isAnonymous = false) => {
  await database.insert(user).values({
    id,
    name: isAnonymous ? 'Anonymous User' : 'Registered User',
    email: `${id}@example.com`,
    emailVerified: !isAnonymous,
    isAnonymous,
  })
}

const loadRequiredPrice = async (database: TestDatabase, identity: ManagedInferenceIdentity) => {
  const price = await loadInferencePrice(database, identity)
  expect(price).not.toBeNull()
  return price!
}

const usageInput = (
  id: string,
  userId: string,
  price: InferencePrice,
  counts: InferenceTokenCounts = { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
): RecordInferenceUsageInput => ({ id, userId, price, counts })

/** A hold of a fixed amount, whatever the price. */
const fixedHold = (id: string, maxCostNanoUsd: bigint) => ({ id, maxCostNanoUsd: () => maxCostNanoUsd })
const noMonthlyLimit = async () => null

describe('inference usage ledger', () => {
  let database: TestDatabase
  let client: Awaited<ReturnType<typeof createTestDb>>['client']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    const testDb = await createTestDb()
    database = testDb.db
    client = testDb.client
    cleanup = testDb.cleanup
  })

  afterEach(async () => {
    setSystemTime()
    await cleanup()
  })

  describe('schema and prices', () => {
    it('has the required keys, index, database clocks, and only the user cascade foreign key', async () => {
      const primaryKey = await client.query<{ column_name: string; ordinal_position: number }>(
        `select kcu.column_name, kcu.ordinal_position
         from information_schema.table_constraints tc
         join information_schema.key_column_usage kcu
           on kcu.constraint_name = tc.constraint_name
          and kcu.constraint_schema = tc.constraint_schema
         where tc.table_name = 'inference_prices'
           and tc.constraint_type = 'PRIMARY KEY'
         order by kcu.ordinal_position`,
      )
      const indexes = await client.query<{ indexdef: string }>(
        `select indexdef
         from pg_indexes
         where tablename = 'inference_usage'
           and indexname = 'inference_usage_user_id_created_at_idx'`,
      )
      const clockColumns = await client.query<{
        table_name: string
        column_name: string
        data_type: string
        column_default: string
      }>(
        `select table_name, column_name, data_type, column_default
         from information_schema.columns
         where (table_name = 'inference_prices' and column_name = 'updated_at')
            or (table_name = 'inference_usage' and column_name = 'created_at')
         order by table_name`,
      )
      const foreignKeys = await client.query<{
        column_name: string
        foreign_table_name: string
        delete_rule: string
      }>(
        `select kcu.column_name, ccu.table_name as foreign_table_name, rc.delete_rule
         from information_schema.table_constraints tc
         join information_schema.key_column_usage kcu
           on kcu.constraint_name = tc.constraint_name
          and kcu.constraint_schema = tc.constraint_schema
         join information_schema.referential_constraints rc
           on rc.constraint_name = tc.constraint_name
          and rc.constraint_schema = tc.constraint_schema
         join information_schema.constraint_column_usage ccu
           on ccu.constraint_name = rc.unique_constraint_name
          and ccu.constraint_schema = rc.unique_constraint_schema
         where tc.table_name = 'inference_usage'
           and tc.constraint_type = 'FOREIGN KEY'`,
      )

      expect(primaryKey.rows.map((row) => row.column_name)).toEqual(['provider', 'model'])
      expect(indexes.rows).toHaveLength(1)
      expect(indexes.rows[0]?.indexdef.replaceAll('"', '')).toContain('(user_id, created_at)')
      expect(clockColumns.rows).toEqual([
        {
          table_name: 'inference_prices',
          column_name: 'updated_at',
          data_type: 'timestamp with time zone',
          column_default: 'now()',
        },
        {
          table_name: 'inference_usage',
          column_name: 'created_at',
          data_type: 'timestamp with time zone',
          column_default: 'now()',
        },
      ])
      expect(foreignKeys.rows).toEqual([{ column_name: 'user_id', foreign_table_name: 'user', delete_rule: 'CASCADE' }])
    })

    it('keeps inference tables out of every PowerSync schema and sync-rule config', async () => {
      const repositoryRoot = resolve(import.meta.dir, '../../..')
      const powerSyncFiles = [
        'backend/src/db/powersync-schema.ts',
        'shared/powersync-tables.ts',
        'src/db/powersync/schema.ts',
        'src/db/tables.ts',
        'src/db/schema.ts',
        'powersync-service/config/config.yaml',
        'deploy/config/powersync-config.yaml',
        'deploy/k8s/templates/configmaps.yaml',
      ]
      const contents = await Promise.all(
        powerSyncFiles.map(async (file) => [file, await Bun.file(resolve(repositoryRoot, file)).text()] as const),
      )

      for (const [file, content] of contents) {
        expect(content, file).not.toContain('inference_prices')
        expect(content, file).not.toContain('inference_usage')
      }
    })

    it('uses PostgreSQL integer token columns and bigint money columns', async () => {
      const result = await client.query<{ column_name: string; data_type: string }>(
        `select column_name, data_type
         from information_schema.columns
         where table_name in ('inference_prices', 'inference_usage')
           and column_name in (
             'input_nano_usd_per_token',
             'output_nano_usd_per_token',
             'cache_read_nano_usd_per_token',
             'prompt_tokens',
             'completion_tokens',
             'total_tokens',
             'cost_nano_usd'
           )`,
      )
      const types = Object.fromEntries(result.rows.map((row) => [row.column_name, row.data_type]))

      expect(types).toEqual({
        input_nano_usd_per_token: 'bigint',
        output_nano_usd_per_token: 'bigint',
        cache_read_nano_usd_per_token: 'bigint',
        prompt_tokens: 'integer',
        completion_tokens: 'integer',
        total_tokens: 'integer',
        cost_nano_usd: 'bigint',
      })
    })

    it('loads all three exact canonical current prices', async () => {
      expect(await loadInferencePrice(database, deepseekIdentity)).toEqual({
        ...deepseekIdentity,
        inputNanoUsdPerToken: 300n,
        outputNanoUsdPerToken: 700n,
      })
      expect(await loadInferencePrice(database, opusIdentity)).toEqual({
        ...opusIdentity,
        inputNanoUsdPerToken: 5_000n,
        outputNanoUsdPerToken: 25_000n,
      })
      expect(await loadInferencePrice(database, glmIdentity)).toEqual({
        ...glmIdentity,
        inputNanoUsdPerToken: 1_500n,
        outputNanoUsdPerToken: 5_250n,
      })
    })

    it('returns null when the exact canonical price is missing', async () => {
      expect(await loadInferencePrice(database, { provider: 'tinfoil', model: 'missing-model' })).toBeNull()
      expect(await loadInferencePrice(database, { provider: 'anthropic', model: 'deepseek-v4-flash' })).toBeNull()
    })

    it('rejects negative rates with database constraints', async () => {
      await expect(
        Promise.resolve(
          database.insert(inferencePrices).values({
            provider: 'test',
            model: 'negative-input',
            inputNanoUsdPerToken: -1n,
            outputNanoUsdPerToken: 0n,
          }),
        ),
      ).rejects.toThrow()
      await expect(
        Promise.resolve(
          database.insert(inferencePrices).values({
            provider: 'test',
            model: 'negative-output',
            inputNanoUsdPerToken: 0n,
            outputNanoUsdPerToken: -1n,
          }),
        ),
      ).rejects.toThrow()
      await expect(
        Promise.resolve(
          database.insert(inferencePrices).values({
            provider: 'test',
            model: 'negative-cache-read',
            inputNanoUsdPerToken: 0n,
            outputNanoUsdPerToken: 0n,
            cacheReadNanoUsdPerToken: -1n,
          }),
        ),
      ).rejects.toThrow()
    })
  })

  describe('cost calculation', () => {
    it('calculates exact costs for all canonical price fixtures', () => {
      expect(
        calculateInferenceCost(
          { promptTokens: 10_000, completionTokens: 10_000, totalTokens: 20_000 },
          { ...deepseekIdentity, inputNanoUsdPerToken: 300n, outputNanoUsdPerToken: 700n },
        ),
      ).toBe(10_000_000n)
      expect(
        calculateInferenceCost(
          { promptTokens: 5_000, completionTokens: 1_000, totalTokens: 6_000 },
          { ...opusIdentity, inputNanoUsdPerToken: 5_000n, outputNanoUsdPerToken: 25_000n },
        ),
      ).toBe(50_000_000n)
      expect(
        calculateInferenceCost(
          { promptTokens: 10_000, completionTokens: 5_000, totalTokens: 15_000 },
          { ...glmIdentity, inputNanoUsdPerToken: 1_500n, outputNanoUsdPerToken: 5_250n },
        ),
      ).toBe(41_250_000n)
    })

    it('prices only prompt and completion tokens even when optional details exist', () => {
      const counts = {
        promptTokens: 2,
        completionTokens: 3,
        totalTokens: 999,
        cachedInputTokens: 800,
        reasoningTokens: 700,
      }
      const price = { ...deepseekIdentity, inputNanoUsdPerToken: 300n, outputNanoUsdPerToken: 700n }

      expect(calculateInferenceCost(counts, price)).toBe(2_700n)
    })

    it('applies Anthropic 5-minute, 1-hour, and read cache rates', () => {
      expect(
        calculateInferenceCost(
          {
            promptTokens: 60,
            completionTokens: 4,
            totalTokens: 64,
            cacheCreationTokens: 20,
            cacheCreation1hTokens: 5,
            cacheReadTokens: 30,
          },
          { ...opusIdentity, inputNanoUsdPerToken: 5_000n, outputNanoUsdPerToken: 25_000n },
        ),
      ).toBe(308_750n)
    })

    it('prefers a row cache-read rate over the Anthropic tenth-of-input rule', () => {
      expect(
        calculateInferenceCost(
          { promptTokens: 60, completionTokens: 4, totalTokens: 64, cacheReadTokens: 30 },
          {
            ...opusIdentity,
            inputNanoUsdPerToken: 5_000n,
            outputNanoUsdPerToken: 25_000n,
            cacheReadNanoUsdPerToken: 400n,
          },
        ),
      ).toBe(262_000n)
    })

    it('accepts the signed PostgreSQL bigint maximum and rejects overflow', () => {
      const counts = { promptTokens: 1, completionTokens: 0, totalTokens: 1 }

      expect(
        calculateInferenceCost(counts, {
          ...deepseekIdentity,
          inputNanoUsdPerToken: postgresBigintMax,
          outputNanoUsdPerToken: 0n,
        }),
      ).toBe(postgresBigintMax)
      expect(() =>
        calculateInferenceCost(counts, {
          ...deepseekIdentity,
          inputNanoUsdPerToken: postgresBigintMax + 1n,
          outputNanoUsdPerToken: 0n,
        }),
      ).toThrow(InferenceCostOverflowError)
    })
  })

  describe('fireworks', () => {
    const clearCacheReadPrice = async (identity: ManagedInferenceIdentity) => {
      await database
        .update(inferencePrices)
        .set({ cacheReadNanoUsdPerToken: null })
        .where(and(eq(inferencePrices.provider, identity.provider), eq(inferencePrices.model, identity.model)))
    }

    it('admits seeded fireworks models with their list prices', async () => {
      await insertUser(database, 'fireworks-admission-user')
      await setUsageQuotas(database, { registeredFiveHourCents: 100, registeredSevenDayCents: 1_000 })

      expect(
        await checkManagedInferenceAdmission(
          database,
          fireworksGlmIdentity,
          'fireworks-admission-user',
          false,
          fixedHold('fireworks-glm-hold', 1n),
          noMonthlyLimit,
        ),
      ).toEqual({
        outcome: 'allowed',
        price: {
          ...fireworksGlmIdentity,
          inputNanoUsdPerToken: 1_400n,
          outputNanoUsdPerToken: 4_400n,
          cacheReadNanoUsdPerToken: 260n,
        },
      })
      expect(
        await checkManagedInferenceAdmission(
          database,
          fireworksMinimaxIdentity,
          'fireworks-admission-user',
          false,
          fixedHold('fireworks-minimax-hold', 1n),
          noMonthlyLimit,
        ),
      ).toEqual({
        outcome: 'allowed',
        price: {
          ...fireworksMinimaxIdentity,
          inputNanoUsdPerToken: 300n,
          outputNanoUsdPerToken: 1_200n,
          cacheReadNanoUsdPerToken: 60n,
        },
      })
    })

    it('omits the cache-read rate when the row has none', async () => {
      await clearCacheReadPrice(fireworksGlmIdentity)

      expect(await loadInferencePrice(database, fireworksGlmIdentity)).toEqual({
        ...fireworksGlmIdentity,
        inputNanoUsdPerToken: 1_400n,
        outputNanoUsdPerToken: 4_400n,
      })
    })

    it('bills cached prompt tokens at the cache-read rate', () => {
      expect(
        calculateInferenceCost(
          { promptTokens: 1_000, completionTokens: 500, totalTokens: 1_500, cacheReadTokens: 800 },
          {
            ...fireworksMinimaxIdentity,
            inputNanoUsdPerToken: 300n,
            outputNanoUsdPerToken: 1_200n,
            cacheReadNanoUsdPerToken: 60n,
          },
        ),
      ).toBe(708_000n)
    })

    it('ignores cache creation counts for non-anthropic providers', () => {
      expect(
        calculateInferenceCost(
          {
            promptTokens: 1_000,
            completionTokens: 0,
            totalTokens: 1_000,
            cacheCreationTokens: 900,
            cacheReadTokens: 100,
          },
          {
            ...fireworksMinimaxIdentity,
            inputNanoUsdPerToken: 300n,
            outputNanoUsdPerToken: 1_200n,
            cacheReadNanoUsdPerToken: 60n,
          },
        ),
      ).toBe(276_000n)
    })

    it('records cached prompt tokens at the seeded cache-read rate', async () => {
      const userId = 'fireworks-record-user'
      await insertUser(database, userId)
      const price = await loadRequiredPrice(database, fireworksGlmIdentity)

      await recordInferenceUsage(
        database,
        usageInput('fireworks-usage', userId, price, {
          promptTokens: 1_000,
          completionTokens: 500,
          totalTokens: 1_500,
          cacheReadTokens: 800,
        }),
      )

      const [row] = await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'fireworks-usage'))
      expect(row).toMatchObject({
        provider: 'fireworks',
        model: fireworksGlmIdentity.model,
        costNanoUsd: 2_688_000n,
      })
    })

    it('bills cached prompt tokens at the input rate when the row has no cache-read rate', async () => {
      const userId = 'fireworks-unpriced-cache-user'
      await insertUser(database, userId)
      await clearCacheReadPrice(fireworksGlmIdentity)
      const price = await loadRequiredPrice(database, fireworksGlmIdentity)

      await recordInferenceUsage(
        database,
        usageInput('fireworks-unpriced-cache-usage', userId, price, {
          promptTokens: 1_000,
          completionTokens: 500,
          totalTokens: 1_500,
          cacheReadTokens: 800,
        }),
      )

      const [row] = await database
        .select()
        .from(inferenceUsage)
        .where(eq(inferenceUsage.id, 'fireworks-unpriced-cache-usage'))
      expect(row.costNanoUsd).toBe(3_600_000n)
    })

    it('rejects cached prompt tokens above the prompt total before insertion', async () => {
      const userId = 'fireworks-excess-cache-user'
      await insertUser(database, userId)
      const price = await loadRequiredPrice(database, fireworksGlmIdentity)

      await expect(
        recordInferenceUsage(
          database,
          usageInput('fireworks-excess-cache-usage', userId, price, {
            promptTokens: 1_000,
            completionTokens: 500,
            totalTokens: 1_500,
            cacheReadTokens: 1_001,
          }),
        ),
      ).rejects.toBeInstanceOf(InferenceTokenCountOutOfRangeError)
      expect(
        await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'fireworks-excess-cache-usage')),
      ).toHaveLength(0)
    })
  })

  describe('recording', () => {
    it('persists canonical identity and an anonymous user ID', async () => {
      const userId = 'anonymous-ledger-user'
      await insertUser(database, userId, true)
      const price = await loadRequiredPrice(database, glmIdentity)

      expect(await recordInferenceUsage(database, usageInput('anonymous-usage', userId, price))).toBe('inserted')

      const rows = await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'anonymous-usage'))
      expect(rows[0]).toMatchObject({
        id: 'anonymous-usage',
        userId,
        provider: 'tinfoil',
        model: 'glm-5-2',
        promptTokens: 10,
        completionTokens: 20,
        totalTokens: 30,
        costNanoUsd: 120_000n,
      })
    })

    it('retains the first values on sequential replay', async () => {
      const userId = 'sequential-replay-user'
      await insertUser(database, userId)
      const price = await loadRequiredPrice(database, deepseekIdentity)

      expect(await recordInferenceUsage(database, usageInput('sequential-replay', userId, price))).toBe('inserted')
      expect(
        await recordInferenceUsage(
          database,
          usageInput('sequential-replay', userId, price, {
            promptTokens: 999,
            completionTokens: 999,
            totalTokens: 999,
          }),
        ),
      ).toBe('duplicate')

      const [row] = await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'sequential-replay'))
      expect(row).toMatchObject({ promptTokens: 10, completionTokens: 20, totalTokens: 30, costNanoUsd: 17_000n })
    })

    it('stores one row under concurrent replay', async () => {
      const userId = 'concurrent-replay-user'
      await insertUser(database, userId)
      const price = await loadRequiredPrice(database, deepseekIdentity)
      const input = usageInput('concurrent-replay', userId, price)

      const results = await Promise.all([recordInferenceUsage(database, input), recordInferenceUsage(database, input)])
      const rows = await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, input.id))

      expect(results.sort()).toEqual(['duplicate', 'inserted'])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ promptTokens: 10, completionTokens: 20, totalTokens: 30 })
    })

    it('accepts the PostgreSQL integer maximum and rejects the next safe integer before insertion', async () => {
      const userId = 'integer-boundary-user'
      await insertUser(database, userId)
      const zeroPrice: InferencePrice = {
        ...deepseekIdentity,
        inputNanoUsdPerToken: 0n,
        outputNanoUsdPerToken: 0n,
      }

      expect(
        await recordInferenceUsage(
          database,
          usageInput('integer-max', userId, zeroPrice, {
            promptTokens: maxPostgresInteger,
            completionTokens: maxPostgresInteger,
            totalTokens: maxPostgresInteger,
          }),
        ),
      ).toBe('inserted')

      await expect(
        recordInferenceUsage(
          database,
          usageInput('integer-overflow', userId, zeroPrice, {
            promptTokens: maxPostgresInteger + 1,
            completionTokens: 0,
            totalTokens: maxPostgresInteger + 1,
          }),
        ),
      ).rejects.toBeInstanceOf(InferenceTokenCountOutOfRangeError)
      expect(
        await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'integer-overflow')),
      ).toHaveLength(0)
    })

    it('preserves the historical cost snapshot after a current price update', async () => {
      const userId = 'price-snapshot-user'
      await insertUser(database, userId)
      const originalPrice = await loadRequiredPrice(database, deepseekIdentity)
      await recordInferenceUsage(database, usageInput('price-snapshot', userId, originalPrice))

      await database
        .update(inferencePrices)
        .set({ inputNanoUsdPerToken: 900n, outputNanoUsdPerToken: 1_100n })
        .where(
          and(
            eq(inferencePrices.provider, deepseekIdentity.provider),
            eq(inferencePrices.model, deepseekIdentity.model),
          ),
        )

      expect(await loadInferencePrice(database, deepseekIdentity)).toEqual({
        ...deepseekIdentity,
        inputNanoUsdPerToken: 900n,
        outputNanoUsdPerToken: 1_100n,
      })
      const [historical] = await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'price-snapshot'))
      expect(historical.costNanoUsd).toBe(17_000n)
    })

    it('rejects negative counts and costs with database constraints', async () => {
      const userId = 'negative-constraint-user'
      await insertUser(database, userId)
      const base = {
        userId,
        provider: 'tinfoil',
        model: 'deepseek-v4-flash',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costNanoUsd: 0n,
      }

      for (const values of [
        { ...base, id: 'negative-prompt', promptTokens: -1 },
        { ...base, id: 'negative-completion', completionTokens: -1 },
        { ...base, id: 'negative-total', totalTokens: -1 },
        { ...base, id: 'negative-cost', costNanoUsd: -1n },
      ]) {
        await expect(Promise.resolve(database.insert(inferenceUsage).values(values))).rejects.toThrow()
      }
    })

    it('cascades usage on user deletion without deleting prices', async () => {
      const userId = 'cascade-ledger-user'
      await insertUser(database, userId)
      const price = await loadRequiredPrice(database, opusIdentity)
      await recordInferenceUsage(database, usageInput('cascade-usage', userId, price))

      await database.delete(user).where(eq(user.id, userId))

      expect(await database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))).toHaveLength(0)
      expect(await loadInferencePrice(database, opusIdentity)).toEqual(price)
    })

    it('surfaces database failures to the caller', async () => {
      await database.execute(sql`drop table inference_prices`)

      await expect(loadInferencePrice(database, deepseekIdentity)).rejects.toThrow()
    })
  })

  describe('agent usage', () => {
    const agentId = 'agent-under-test'
    const agentRows = (userId: string) =>
      database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))

    it('records a settled agent row priced from the agent price', async () => {
      const userId = 'agent-priced-user'
      await insertUser(database, userId)
      await database
        .insert(inferencePrices)
        .values({ provider: 'agent', model: agentId, inputNanoUsdPerToken: 2_500n, outputNanoUsdPerToken: 3_000n })

      const result = await recordAgentUsage(database, userId, agentId, {
        inputTokens: 3725,
        outputTokens: 29,
        totalTokens: 3754,
      })

      expect(result).toBe('inserted')
      const [row] = await agentRows(userId)
      expect(row).toMatchObject({
        provider: 'agent',
        model: agentId,
        promptTokens: 3725,
        completionTokens: 29,
        totalTokens: 3754,
        costNanoUsd: 9_399_500n,
        settled: true,
      })
      expect(row.id).toMatch(/^[0-9a-f-]{36}$/)
    })

    it('records the row at zero cost when the agent has no price', async () => {
      const userId = 'agent-unpriced-user'
      await insertUser(database, userId)

      await recordAgentUsage(database, userId, agentId, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })

      const [row] = await agentRows(userId)
      expect(row).toMatchObject({ provider: 'agent', model: agentId, totalTokens: 15, costNanoUsd: 0n, settled: true })
    })

    it('writes one row per observed turn', async () => {
      const userId = 'agent-two-turns-user'
      await insertUser(database, userId)
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }

      await recordAgentUsage(database, userId, agentId, usage)
      await recordAgentUsage(database, userId, agentId, usage)

      expect(await agentRows(userId)).toHaveLength(2)
    })

    it.each([
      ['no cache rate', null, 2_500n],
      ['a discount', 250n, 250n],
      ['free reads', 0n, 0n],
    ] as const)(
      'bills agent cache reads with %s and writes as input',
      async (_label, cacheReadNanoUsdPerToken, readRate) => {
        const userId = 'agent-cached-user'
        await insertUser(database, userId)
        await database.insert(inferencePrices).values({
          provider: 'agent',
          model: agentId,
          inputNanoUsdPerToken: 2_500n,
          outputNanoUsdPerToken: 3_000n,
          cacheReadNanoUsdPerToken,
        })
        const reads = maxPostgresInteger - 130
        const usage = observeAgentUsage(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: reads, cachedWriteTokens: 20 },
            },
          }),
        )

        await recordAgentUsage(database, userId, agentId, usage!)

        const [row] = await agentRows(userId)
        expect(row.promptTokens).toBe(maxPostgresInteger - 10)
        expect(row.completionTokens).toBe(10)
        expect(row.totalTokens).toBe(maxPostgresInteger)
        expect(row.costNanoUsd).toBe(120n * 2_500n + BigInt(reads) * readRate + 10n * 3_000n)
      },
    )

    it('leaves a user limit unchanged, while a managed row still counts', async () => {
      const userId = 'agent-limit-user'
      await insertUser(database, userId)
      await setUsageQuotas(database, { registeredFiveHourCents: 1, registeredSevenDayCents: 1 })
      await database
        .insert(inferencePrices)
        .values({ provider: 'agent', model: agentId, inputNanoUsdPerToken: 1_000_000n, outputNanoUsdPerToken: 0n })

      await recordAgentUsage(database, userId, agentId, { inputTokens: 100, outputTokens: 0, totalTokens: 100 })
      const afterAgent = decideQuota(await readInferenceSpend(database, userId, false), null)

      expect(afterAgent.fiveHourSpentNanoUsd).toBe(0n)
      expect(afterAgent.allowed).toBe(true)

      const managedPrice: InferencePrice = {
        provider: 'tinfoil',
        model: 'synthetic-managed-model',
        inputNanoUsdPerToken: 1_000n,
        outputNanoUsdPerToken: 2_000n,
      }
      await recordInferenceUsage(database, usageInput('agent-limit-managed', userId, managedPrice))
      const afterManaged = await readInferenceSpend(database, userId, false)

      expect(afterManaged.fiveHourSpentNanoUsd).toBe(10n * 1_000n + 20n * 2_000n)
    })
  })

  describe('rolling quotas', () => {
    /** Keep PGlite's statement clock at the transaction start for exact boundary checks. */
    const freezeClock = async () => {
      const { rows } = await client.query<{ now: Date }>('select now()')
      setSystemTime(rows[0].now)
    }

    const insertSpend = async (userId: string, id: string, costNanoUsd: bigint, age: string) => {
      await database.execute(sql`
        insert into inference_usage (
          id, user_id, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_nano_usd, created_at
        ) values (
          ${id}, ${userId}, 'tinfoil', 'deepseek-v4-flash', 0, 0, 0, ${costNanoUsd}, now() - ${age}::interval
        )
      `)
    }

    it('uses database-clock inclusive 5h and 7d boundaries', async () => {
      await freezeClock()
      const userId = 'rolling-boundary-user'
      await insertUser(database, userId)
      await insertSpend(userId, 'inside-five', 1n, '4 hours 59 minutes')
      await insertSpend(userId, 'exact-five', 2n, '5 hours')
      await insertSpend(userId, 'outside-five', 4n, '5 hours 1 millisecond')
      await insertSpend(userId, 'exact-seven', 8n, '7 days')
      await insertSpend(userId, 'outside-seven', 16n, '7 days 1 millisecond')

      await setUsageQuotas(database, { registeredFiveHourCents: 1, registeredSevenDayCents: 1 })
      const decision = decideQuota(await readInferenceSpend(database, userId, false), null)

      expect(decision.fiveHourSpentNanoUsd).toBe(3n)
      expect(decision.sevenDaySpentNanoUsd).toBe(15n)
      expect(decision.allowed).toBe(true)
    })

    it.each([
      ['below', oneCentNanoUsd - 1n, true],
      ['exactly at', oneCentNanoUsd, false],
      ['above', oneCentNanoUsd + 1n, false],
    ] as const)('%s the 5h limit', async (_label, costNanoUsd, allowed) => {
      const userId = `five-hour-${_label.replaceAll(' ', '-')}`
      await insertUser(database, userId)
      await insertSpend(userId, `${userId}-usage`, costNanoUsd, '1 hour')

      await setUsageQuotas(database, { registeredFiveHourCents: 1, registeredSevenDayCents: 10 })
      const decision = decideQuota(await readInferenceSpend(database, userId, false), null)

      expect(decision.allowed).toBe(allowed)
      expect(decision.exceededWindow).toBe(allowed ? null : '5h')
    })

    it('gives 5h precedence when both windows are exceeded', async () => {
      const userId = 'both-windows-user'
      await insertUser(database, userId)
      await insertSpend(userId, 'both-windows-usage', oneCentNanoUsd, '1 hour')

      await setUsageQuotas(database, { registeredFiveHourCents: 1, registeredSevenDayCents: 1 })
      const decision = decideQuota(await readInferenceSpend(database, userId, false), null)

      expect(decision.allowed).toBe(false)
      expect(decision.exceededWindow).toBe('5h')
    })

    it('reports a seven-day-only exceedance', async () => {
      const userId = 'seven-day-only-user'
      await insertUser(database, userId)
      await insertSpend(userId, 'seven-day-only-usage', oneCentNanoUsd, '6 hours')

      await setUsageQuotas(database, { registeredFiveHourCents: 1, registeredSevenDayCents: 1 })
      const decision = decideQuota(await readInferenceSpend(database, userId, false), null)

      expect(decision.fiveHourSpentNanoUsd).toBe(0n)
      expect(decision.allowed).toBe(false)
      expect(decision.exceededWindow).toBe('7d')
    })

    it('uses one aggregate database statement for both windows', async () => {
      const userId = 'one-query-user'
      await insertUser(database, userId)
      let selectCalls = 0
      const countingDatabase = {
        insert: database.insert,
        select: ((fields) => {
          selectCalls += 1
          return database.select(fields)
        }) as InferenceDatabase['select'],
      }

      await setUsageQuotas(database, { registeredFiveHourCents: 7 })
      expect(await readInferenceSpend(countingDatabase, userId, false)).toMatchObject({
        limits: { fiveHourCents: 7, sevenDayCents: null },
        fiveHourSpentNanoUsd: 0n,
        sevenDaySpentNanoUsd: 0n,
        monthSpentNanoUsd: 0n,
        hasRollingSpend: false,
      })

      expect(selectCalls).toBe(1)
    })

    it.each([
      [null, null, null, 20n, null],
      [null, null, 9, 9n, '7d'],
      [null, 8, null, 8n, '5h'],
      [null, 8, 9, 8n, '5h'],
      [7, null, null, 7n, 'month'],
      [7, null, 9, 7n, 'month'],
      [7, 8, null, 7n, 'month'],
      [7, 8, 9, 7n, 'month'],
    ] as const)('meters month %s, five hours %s and seven days %s', async (month, five, week, held, first) => {
      const userId = 'optional-limits'
      await insertUser(database, userId)
      await setUsageQuotas(database, { registeredFiveHourCents: five, registeredSevenDayCents: week })
      const admit = (id: string, cost: bigint) =>
        checkManagedInferenceAdmission(
          database,
          deepseekIdentity,
          userId,
          false,
          fixedHold(id, cost),
          async () => month,
        )
      expect((await admit('maximum', 20n * oneCentNanoUsd)).outcome).toBe('allowed')
      const [row] = await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'maximum'))
      expect(row.costNanoUsd).toBe(held * oneCentNanoUsd)
      await retainInferenceHold(database, row.id)
      expect(decideQuota(await readInferenceSpend(database, userId, false), month).exceededWindow).toBe(first)
      await insertSpend(userId, 'more', 10n * oneCentNanoUsd, '0 seconds')
      const result = await admit('free', 0n)
      if (first === null) {
        expect(result.outcome).toBe('allowed')
      } else {
        expect(result).toMatchObject({ outcome: 'quota-exceeded', decision: { exceededWindow: first } })
      }
    })

    it('sums uncapped holds beyond the range of a single ledger row', async () => {
      await insertUser(database, 'uncapped')
      for (const id of ['first', 'second']) {
        const result = await checkManagedInferenceAdmission(
          database,
          deepseekIdentity,
          'uncapped',
          false,
          fixedHold(id, postgresBigintMax),
          noMonthlyLimit,
        )
        expect(result.outcome).toBe('allowed')
      }
      expect((await readInferenceSpend(database, 'uncapped', false)).monthSpentNanoUsd).toBe(2n * postgresBigintMax)
    })

    it('fails closed when the public server has not seeded the settings', async () => {
      await database.delete(orgUsageQuota).where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
      await expect(readInferenceSpend(database, 'first-turn', false)).rejects.toMatchObject({
        statusCode: 503,
        body: { code: 'USAGE_QUOTA_UNAVAILABLE' },
      })
    })

    for (const scope of ['member', 'organization'] as const) {
      it.each(['fiveHourFrom', 'sevenDayFrom', 'monthFrom', 'all'] as const)(
        `applies the ${scope} %s reset strictly after its microsecond`,
        async (window) => {
          const userId = 'reset-member'
          const peer = 'reset-peer'
          await insertUser(database, userId)
          await insertUser(database, peer)
          const membership = await addTestMembership(database, userId)
          await addTestMembership(database, peer)
          for (const id of [userId, peer]) {
            await insertSpend(id, id + '-at', 1n, '0 seconds')
            await insertSpend(id, id + '-after', 2n, '-1 microsecond')
          }
          const floor = sql`now()`
          const reset =
            window === 'all' ? { fiveHourFrom: floor, sevenDayFrom: floor, monthFrom: floor } : { [window]: floor }
          if (scope === 'member') {
            await database.insert(orgMemberQuota).values({ membershipId: membership.id, ...reset })
          } else {
            await database.update(orgUsageQuota).set(reset).where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
          }
          const expected = {
            fiveHourSpentNanoUsd: 'fiveHourFrom' in reset ? 2n : 3n,
            sevenDaySpentNanoUsd: 'sevenDayFrom' in reset ? 2n : 3n,
            monthSpentNanoUsd: 'monthFrom' in reset ? 2n : 3n,
            monthToDateNanoUsd: 3n,
          }
          expect(await readInferenceSpend(database, userId, false)).toMatchObject(expected)
          expect(await readInferenceSpend(database, peer, false)).toMatchObject(
            scope === 'organization'
              ? expected
              : {
                  fiveHourSpentNanoUsd: 3n,
                  sevenDaySpentNanoUsd: 3n,
                  monthSpentNanoUsd: 3n,
                  monthToDateNanoUsd: 3n,
                },
          )
        },
      )
    }

    it('takes the later reset per window without extending the natural window, and ignores both for anonymous calls', async () => {
      const userId = 'overlapping-resets'
      await insertUser(database, userId)
      const membership = await addTestMembership(database, userId)
      await setUsageQuotas(database, { anonymousFiveHourCents: 1, registeredFiveHourCents: 2 })
      await insertSpend(userId, 'old', 1n, '6 hours')
      await insertSpend(userId, 'recent', oneCentNanoUsd, '0 seconds')
      await database
        .update(orgUsageQuota)
        .set({
          fiveHourFrom: sql`now()`,
          sevenDayFrom: sql`now() - interval '1 hour'`,
          monthFrom: sql`now()`,
        })
        .where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
      await database.insert(orgMemberQuota).values({
        membershipId: membership.id,
        fiveHourFrom: sql`now() - interval '1 hour'`,
        sevenDayFrom: sql`now()`,
      })
      expect(await readInferenceSpend(database, userId, false)).toMatchObject({
        fiveHourSpentNanoUsd: 0n,
        sevenDaySpentNanoUsd: 0n,
        monthSpentNanoUsd: 0n,
        hasRollingSpend: true,
      })
      const anonymous = await readInferenceSpend(database, userId, true)
      expect(anonymous).toMatchObject({
        fiveHourSpentNanoUsd: oneCentNanoUsd,
        sevenDaySpentNanoUsd: oneCentNanoUsd + 1n,
        monthSpentNanoUsd: anonymous.monthToDateNanoUsd,
        limits: { fiveHourCents: 1, sevenDayCents: null },
      })
      expect(decideQuota(anonymous, null).exceededWindow).toBe('5h')
      const early = sql`now() - interval '8 days'`
      await database
        .update(orgUsageQuota)
        .set({ fiveHourFrom: early })
        .where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
      await database
        .update(orgMemberQuota)
        .set({ fiveHourFrom: early })
        .where(eq(orgMemberQuota.membershipId, membership.id))
      expect((await readInferenceSpend(database, userId, false)).fiveHourSpentNanoUsd).toBe(oneCentNanoUsd)
    })

    describe('holds', () => {
      beforeEach(async () => {
        await setUsageQuotas(database, { registeredFiveHourCents: 10, registeredSevenDayCents: 100 })
      })
      const sixCents = 6n * oneCentNanoUsd
      const sixCentCounts = { promptTokens: 200_000, completionTokens: 0, totalTokens: 200_000 }
      const admit = (userId: string, id: string, maxCostNanoUsd = sixCents) =>
        checkManagedInferenceAdmission(
          database,
          deepseekIdentity,
          userId,
          false,
          fixedHold(id, maxCostNanoUsd),
          noMonthlyLimit,
        )
      const holdRow = async (id: string) =>
        (await database.select().from(inferenceUsage).where(eq(inferenceUsage.id, id)))[0]

      it('admits one of two concurrent requests whose holds together would pass the limit', async () => {
        const userId = 'concurrent-holds-user'
        await insertUser(database, userId)
        await insertSpend(userId, 'concurrent-holds-spend', 4n * oneCentNanoUsd, '1 hour')

        const outcomes = await Promise.all([admit(userId, 'concurrent-a'), admit(userId, 'concurrent-b')])

        expect(outcomes.map(({ outcome }) => outcome).sort()).toEqual(['allowed', 'request-in-progress'])
        const rows = await database.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))
        expect(rows.filter(({ settled }) => !settled).map(({ costNanoUsd }) => costNanoUsd)).toEqual([sixCents])
      })

      it('admits a request beside held ones only when its whole hold fits in what is left', async () => {
        const crowded = 'crowded-holds-user'
        const roomy = 'roomy-holds-user'
        await insertUser(database, crowded)
        await insertUser(database, roomy)
        await insertSpend(crowded, 'crowded-holds-spend', 4n * oneCentNanoUsd, '1 hour')
        const fourCents = 4n * oneCentNanoUsd

        const crowdedOutcomes = await Promise.all([
          admit(crowded, 'crowded-a', fourCents),
          admit(crowded, 'crowded-b', fourCents),
        ])
        const roomyOutcomes = await Promise.all([
          admit(roomy, 'roomy-a', fourCents),
          admit(roomy, 'roomy-b', fourCents),
        ])

        expect(crowdedOutcomes.map(({ outcome }) => outcome).sort()).toEqual(['allowed', 'request-in-progress'])
        expect(roomyOutcomes.map(({ outcome }) => outcome)).toEqual(['allowed', 'allowed'])
        expect((await readInferenceSpend(database, roomy, false)).fiveHourSpentNanoUsd).toBe(2n * fourCents)
      })

      it('holds a lone request at most what is left, down to the last nano-dollar', async () => {
        const userId = 'capped-hold-user'
        await insertUser(database, userId)
        await insertSpend(userId, 'capped-hold-spend', 10n * oneCentNanoUsd - 1n, '1 hour')

        expect((await admit(userId, 'capped-hold', 50n * oneCentNanoUsd)).outcome).toBe('allowed')
        expect(await holdRow('capped-hold')).toMatchObject({ settled: false, costNanoUsd: 1n })
        // The capped hold fills the limit only while its request runs, so the next one is told to wait.
        expect((await admit(userId, 'beside-capped-hold', 1n)).outcome).toBe('request-in-progress')
      })

      it('takes the per-user advisory lock before it reads the spend it decides on', async () => {
        const userId = 'locked-admission-user'
        await insertUser(database, userId)
        const statements: string[] = []
        const query = client.query.bind(client)
        const querySpy = spyOn(client, 'query').mockImplementation((statement, ...rest) => {
          statements.push(statement)
          return query(statement, ...rest)
        })

        try {
          await admit(userId, 'locked-admission')
        } finally {
          querySpy.mockRestore()
        }

        const indexOf = (fragment: string) => statements.findIndex((statement) => statement.includes(fragment))
        expect(statements.filter((statement) => statement.includes('from "org_usage_quota"'))).toHaveLength(1)
        expect(statements[indexOf('insert into "inference_usage"')]).toContain('statement_timestamp()')
        expect(indexOf('pg_advisory_xact_lock')).toBeGreaterThan(-1)
        expect(indexOf('pg_advisory_xact_lock')).toBeLessThan(indexOf('sum("inference_usage"."cost_nano_usd")'))
        expect(indexOf('sum("inference_usage"."cost_nano_usd")')).toBeLessThan(indexOf('insert into "inference_usage"'))
      })

      it('admits up to the exact limit one at a time, then refuses', async () => {
        const userId = 'sequential-holds-user'
        await insertUser(database, userId)
        await insertSpend(userId, 'sequential-holds-spend', 4n * oneCentNanoUsd, '1 hour')
        const price = await loadRequiredPrice(database, deepseekIdentity)

        expect((await admit(userId, 'sequential-a')).outcome).toBe('allowed')
        await recordInferenceUsage(database, usageInput('sequential-a', userId, price, sixCentCounts))
        const decision = await readInferenceSpend(database, userId, false)
        expect(decision.fiveHourSpentNanoUsd).toBe(10n * oneCentNanoUsd)
        expect((await admit(userId, 'sequential-b')).outcome).toBe('quota-exceeded')
        expect(await holdRow('sequential-b')).toBeUndefined()
      })

      it('charges a hold in full until its usage settles it, once', async () => {
        const userId = 'settled-hold-user'
        await insertUser(database, userId)
        const price = await loadRequiredPrice(database, deepseekIdentity)

        await admit(userId, 'settled-hold')
        expect(await holdRow('settled-hold')).toMatchObject({ settled: false, costNanoUsd: sixCents, totalTokens: 0 })
        expect((await readInferenceSpend(database, userId, false)).fiveHourSpentNanoUsd).toBe(sixCents)

        expect(await recordInferenceUsage(database, usageInput('settled-hold', userId, price))).toBe('inserted')
        expect(
          await recordInferenceUsage(
            database,
            usageInput('settled-hold', userId, price, { promptTokens: 9, completionTokens: 9, totalTokens: 18 }),
          ),
        ).toBe('duplicate')
        expect(await holdRow('settled-hold')).toMatchObject({ settled: true, costNanoUsd: 17_000n, totalTokens: 30 })
      })

      it('releases an unsettled hold and never a settled row', async () => {
        const userId = 'released-hold-user'
        await insertUser(database, userId)
        const price = await loadRequiredPrice(database, deepseekIdentity)

        await admit(userId, 'released-hold')
        await releaseInferenceHold(database, 'released-hold')
        expect(await holdRow('released-hold')).toBeUndefined()

        await admit(userId, 'kept-usage')
        await recordInferenceUsage(database, usageInput('kept-usage', userId, price))
        await releaseInferenceHold(database, 'kept-usage')
        expect(await holdRow('kept-usage')).toMatchObject({ settled: true, costNanoUsd: 17_000n })
      })

      it('keeps a retained hold charged, as spent quota rather than a request still running', async () => {
        const userId = 'retained-hold-user'
        await insertUser(database, userId)
        const price = await loadRequiredPrice(database, deepseekIdentity)
        await admit(userId, 'retained-hold', 10n * oneCentNanoUsd)

        await retainInferenceHold(database, 'retained-hold')
        expect(await holdRow('retained-hold')).toMatchObject({ settled: true, costNanoUsd: 10n * oneCentNanoUsd })
        expect((await admit(userId, 'after-retained-hold')).outcome).toBe('quota-exceeded')

        await admit(userId, 'settled-before-retain', 1n)
        await recordInferenceUsage(database, usageInput('settled-before-retain', userId, price))
        await retainInferenceHold(database, 'settled-before-retain')
        expect(await holdRow('settled-before-retain')).toMatchObject({ settled: true, costNanoUsd: 17_000n })
      })

      it('releases several holds at once and never a settled row', async () => {
        const userId = 'released-holds-user'
        await insertUser(database, userId)
        await admit(userId, 'released-a', oneCentNanoUsd)
        await admit(userId, 'released-b', oneCentNanoUsd)
        await retainInferenceHold(database, 'released-b')

        await releaseInferenceHolds(database, ['released-a', 'released-b'])
        expect(await holdRow('released-a')).toBeUndefined()
        expect(await holdRow('released-b')).toMatchObject({ settled: true })
      })

      it('counts a hold left by a process that died as running until it leaves the 5-hour window', async () => {
        const userId = 'abandoned-hold-user'
        await insertUser(database, userId)
        await admit(userId, 'abandoned-hold', 10n * oneCentNanoUsd)

        expect((await admit(userId, 'after-abandoned-hold')).outcome).toBe('request-in-progress')

        await database
          .update(inferenceUsage)
          .set({ createdAt: sql`now() - interval '5 hours 1 millisecond'` })
          .where(eq(inferenceUsage.id, 'abandoned-hold'))
        // Out of the 5-hour window, the hold no longer counts as running: a request whose maximum cost passes the
        // whole limit is admitted alone, held at what is left. The 7-day window still charges the old hold.
        expect((await admit(userId, 'after-window', 50n * oneCentNanoUsd)).outcome).toBe('allowed')
        expect(await holdRow('after-window')).toMatchObject({ settled: false, costNanoUsd: 10n * oneCentNanoUsd })
        expect((await readInferenceSpend(database, userId, false)).sevenDaySpentNanoUsd).toBe(20n * oneCentNanoUsd)
      })

      it('only blocks on live holds in the windows they still charge', async () => {
        await freezeClock()
        const userId = 'split-hold'
        await insertUser(database, userId)
        await admit(userId, 'old-hold')
        await database
          .update(inferenceUsage)
          .set({ createdAt: sql`now() - interval '5 hours'` })
          .where(eq(inferenceUsage.id, 'old-hold'))
        await database.update(orgUsageQuota).set({ fiveHourFrom: sql`now()` })
        expect(await readInferenceSpend(database, userId, false)).toMatchObject({
          fiveHourLiveHold: false,
          sevenDayLiveHold: true,
          fiveHourSpentNanoUsd: 0n,
          sevenDaySpentNanoUsd: sixCents,
        })
        expect((await admit(userId, 'too-big-for-week', 95n * oneCentNanoUsd)).outcome).toBe('request-in-progress')
        expect((await admit(userId, 'fits-week', 15n * oneCentNanoUsd)).outcome).toBe('allowed')
        expect((await holdRow('fits-week')).costNanoUsd).toBe(10n * oneCentNanoUsd)
        await releaseInferenceHold(database, 'fits-week')
        await database.update(orgUsageQuota).set({ sevenDayFrom: sql`now()` })
        expect((await admit(userId, 'cleared', 100n * oneCentNanoUsd)).outcome).toBe('allowed')
      })

      it('keeps settlement before a reset and charges the next hold after it', async () => {
        const userId = 'reset-during-request'
        await insertUser(database, userId)
        const price = await loadRequiredPrice(database, deepseekIdentity)
        await admit(userId, 'running')
        const before = await holdRow('running')
        const floor = sql`(select created_at from inference_usage where id = 'running')`
        await database.update(orgUsageQuota).set({ fiveHourFrom: floor, sevenDayFrom: floor, monthFrom: floor })
        expect(await readInferenceSpend(database, userId, false)).toMatchObject({
          fiveHourLiveHold: false,
          sevenDayLiveHold: false,
          monthLiveHold: false,
          fiveHourSpentNanoUsd: 0n,
          sevenDaySpentNanoUsd: 0n,
          monthSpentNanoUsd: 0n,
        })
        await recordInferenceUsage(database, usageInput('running', userId, price, sixCentCounts))
        expect((await holdRow('running')).createdAt).toEqual(before.createdAt)
        expect((await admit(userId, 'next')).outcome).toBe('allowed')
        expect(await readInferenceSpend(database, userId, false)).toMatchObject({
          fiveHourSpentNanoUsd: sixCents,
          sevenDaySpentNanoUsd: sixCents,
          monthSpentNanoUsd: sixCents,
          monthToDateNanoUsd: 2n * sixCents,
          monthLiveHold: true,
        })
      })

      it('holds and admits against the 7-day window when it has less left', async () => {
        const userId = 'seven-day-holds-user'
        await insertUser(database, userId)
        await insertSpend(userId, 'seven-day-holds-spend', 4n * oneCentNanoUsd, '6 hours')
        await setUsageQuotas(database, { registeredFiveHourCents: 100, registeredSevenDayCents: 10 })
        const admitWeekly = (id: string, maxCostNanoUsd: bigint) =>
          checkManagedInferenceAdmission(
            database,
            deepseekIdentity,
            userId,
            false,
            fixedHold(id, maxCostNanoUsd),
            noMonthlyLimit,
          )

        expect((await admitWeekly('seven-day-a', 3n * oneCentNanoUsd)).outcome).toBe('allowed')
        expect((await admitWeekly('seven-day-b', 4n * oneCentNanoUsd)).outcome).toBe('request-in-progress')
        await releaseInferenceHold(database, 'seven-day-a')
        expect((await admitWeekly('seven-day-c', 50n * oneCentNanoUsd)).outcome).toBe('allowed')
        expect(await holdRow('seven-day-c')).toMatchObject({ costNanoUsd: 6n * oneCentNanoUsd })
      })
    })

    it('preserves missing-price precedence when quota is also exceeded', async () => {
      const userId = 'missing-price-exceeded-quota-user'
      await insertUser(database, userId)
      await setUsageQuotas(database, { registeredFiveHourCents: 1 })
      await insertSpend(userId, 'missing-price-exceeded-quota-usage', oneCentNanoUsd, '1 hour')
      await database
        .delete(inferencePrices)
        .where(
          and(
            eq(inferencePrices.provider, deepseekIdentity.provider),
            eq(inferencePrices.model, deepseekIdentity.model),
          ),
        )

      expect(
        await checkManagedInferenceAdmission(
          database,
          deepseekIdentity,
          userId,
          false,
          fixedHold('missing-price-hold', 1n),
          noMonthlyLimit,
        ),
      ).toEqual({ outcome: 'price-unavailable' })
    })

    it('combines costs from all three canonical models in one user budget', async () => {
      const userId = 'shared-model-budget-user'
      await insertUser(database, userId)
      const fixtures = [
        [deepseekIdentity, 'shared-deepseek', { promptTokens: 10_000, completionTokens: 10_000, totalTokens: 20_000 }],
        [opusIdentity, 'shared-opus', { promptTokens: 5_000, completionTokens: 1_000, totalTokens: 6_000 }],
        [glmIdentity, 'shared-glm', { promptTokens: 10_000, completionTokens: 5_000, totalTokens: 15_000 }],
      ] as const

      for (const [identity, id, counts] of fixtures) {
        const price = await loadRequiredPrice(database, identity)
        await recordInferenceUsage(database, usageInput(id, userId, price, counts))
      }

      await setUsageQuotas(database, { registeredFiveHourCents: 10, registeredSevenDayCents: 100 })
      const decision = decideQuota(await readInferenceSpend(database, userId, false), null)

      expect(decision.fiveHourSpentNanoUsd).toBe(101_250_000n)
      expect(decision.sevenDaySpentNanoUsd).toBe(101_250_000n)
      expect(decision.allowed).toBe(false)
      expect(decision.exceededWindow).toBe('5h')
    })

    it('selects anonymous and registered quota limits', () => {
      const settings = {
        anonymousFiveHourCents: 10,
        anonymousSevenDayCents: 60,
        registeredFiveHourCents: 1_500,
        registeredSevenDayCents: 7_500,
      }

      expect(getInferenceQuotaLimits(settings, true)).toEqual({ fiveHourCents: 10, sevenDayCents: 60 })
      expect(getInferenceQuotaLimits(settings, false)).toEqual({ fiveHourCents: 1_500, sevenDayCents: 7_500 })
    })
  })
})

describe('monthly usage limits', () => {
  let db: TestDatabase
  let cleanup: () => Promise<void>
  let auth: ReturnType<typeof createAuth>
  const orgId = getCurrentOrganizationId()

  /** A fresh database whose clock reads `now`: Postgres pins `now()` at the start of the test's transaction. */
  const start = async (now?: Date) => {
    if (now) {
      setSystemTime(now)
    }
    ;({ db, cleanup } = await createTestDb())
    auth = createAuth(db)
  }

  afterEach(async () => {
    await cleanup()
    setSystemTime()
  })

  const seedMember = async () => {
    const userId = crypto.randomUUID()
    await insertUser(db, userId)
    const membership = await addTestMembership(db, userId)
    return { userId, membershipId: membership.id }
  }

  const setLimit = (monthlyLimitCents: number, target: Partial<typeof orgUsageLimit.$inferInsert>) =>
    db.insert(orgUsageLimit).values({ id: crypto.randomUUID(), orgId, monthlyLimitCents, ...target })

  const spend = (userId: string, cents: number, { createdAt, settled = true } = {} as SpendOptions) =>
    db.insert(inferenceUsage).values({
      id: crypto.randomUUID(),
      userId,
      provider: agentUsageProvider,
      model: 'agent-1',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costNanoUsd: BigInt(cents) * oneCentNanoUsd,
      settled,
      createdAt,
    })
  type SpendOptions = { createdAt?: Date; settled?: boolean }

  const deps = () => ({ auth, database: db })

  it('applies no limit when none is set, and reads no member when the org has none', async () => {
    await start()
    const { userId } = await seedMember()
    await spend(userId, 1_000)
    const noAdapter = {
      get $context(): never {
        throw new Error('the adapter was read')
      },
    }
    expect(await memberMonthlyLimitCents({ auth: noAdapter, database: db }, userId)).toBeNull()
    expect(await usageLimitReached({ auth: noAdapter, database: db }, userId)).toBe(false)
  })

  it("prefers the member's own limit, even below a group's", async () => {
    await start()
    const { userId, membershipId } = await seedMember()
    await seedLocalGroup(db, 'engineering', [membershipId])
    await setLimit(500, { localGroupId: 'engineering' })
    await setLimit(100, { membershipId })
    expect(await memberMonthlyLimitCents(deps(), userId)).toBe(100)
  })

  it('takes the highest limit among local and SCIM groups', async () => {
    await start()
    const { userId, membershipId } = await seedMember()
    await seedLocalGroup(db, 'engineering', [membershipId])
    await seedLocalGroup(db, 'design', [membershipId])
    await seedScimConnection(db, 'okta')
    await seedScimMembership(db, 'okta', userId, 'okta-research')
    await setLimit(200, { localGroupId: 'engineering' })
    await setLimit(300, { localGroupId: 'design' })
    await setLimit(700, { identityConnectionId: 'okta', scimGroupId: 'okta-research' })
    expect(await memberMonthlyLimitCents(deps(), userId)).toBe(700)
    const groups = await loadMemberGroups({ adapter: (await auth.$context).adapter, database: db }, userId)
    expect(await loadMemberUsageLimit(db, groups!)).toEqual({
      memberCents: null,
      group: { groupId: 'okta-research', name: 'okta-research', cents: 700 },
    })
  })

  it("ignores another member's limit and a group the member is not in", async () => {
    await start()
    const { userId } = await seedMember()
    const other = await seedMember()
    await seedLocalGroup(db, 'finance', [other.membershipId])
    await setLimit(100, { membershipId: other.membershipId })
    await setLimit(100, { localGroupId: 'finance' })
    expect(await memberMonthlyLimitCents(deps(), userId)).toBeNull()
  })

  it("is reached by the month's spend of every provider, holds included", async () => {
    await start()
    const { userId, membershipId } = await seedMember()
    await setLimit(100, { membershipId })
    await spend(userId, 60)
    expect(await usageLimitReached(deps(), userId)).toBe(false)
    await spend(userId, 40, { settled: false })
    expect(await usageLimitReached(deps(), userId)).toBe(true)
  })

  it('uses the new UTC month even when the transaction started in the previous one', async () => {
    await start(new Date('2026-03-31T23:59:59Z'))
    const { userId } = await seedMember()
    await spend(userId, 1)
    expect((await readInferenceSpend(db, userId, false)).monthSpentNanoUsd).toBe(oneCentNanoUsd)
    setSystemTime(new Date('2026-04-01T00:00:00Z'))
    expect(await readInferenceSpend(db, userId, false)).toMatchObject({
      monthSpentNanoUsd: 0n,
      monthToDateNanoUsd: 0n,
    })
  })

  it('only treats a managed hold as running in the month that still counts it', async () => {
    await start(new Date('2026-04-01T00:30:00Z'))
    const { userId, membershipId } = await seedMember()
    const admit = (id: string) =>
      checkManagedInferenceAdmission(db, deepseekIdentity, userId, false, fixedHold(id, oneCentNanoUsd), async () => 1)
    expect((await admit('prior')).outcome).toBe('allowed')
    expect((await admit('crowded')).outcome).toBe('request-in-progress')
    await db
      .update(inferenceUsage)
      .set({ createdAt: new Date('2026-03-31T23:59:59Z') })
      .where(eq(inferenceUsage.id, 'prior'))
    expect((await admit('new-month')).outcome).toBe('allowed')
    await db.insert(orgMemberQuota).values({ membershipId, monthFrom: sql`statement_timestamp()` })
    expect((await admit('after-reset')).outcome).toBe('allowed')
  })

  it('applies the monthly reset to agent turns and keeps their full history', async () => {
    await start()
    const { userId, membershipId } = await seedMember()
    await setLimit(10, { membershipId })
    await spend(userId, 10)
    expect(await usageLimitReached(deps(), userId)).toBe(true)
    await db.insert(orgMemberQuota).values({ membershipId, monthFrom: sql`now()` })
    expect(await usageLimitReached(deps(), userId)).toBe(false)
    expect(await readInferenceSpend(db, userId, false)).toMatchObject({
      monthSpentNanoUsd: 0n,
      monthToDateNanoUsd: 10n * oneCentNanoUsd,
      hasRollingSpend: false,
    })
  })

  it('counts from the start of the UTC month', async () => {
    await start(new Date('2026-04-01T00:30:00Z'))
    const { userId, membershipId } = await seedMember()
    await setLimit(100, { membershipId })
    await db.update(orgUsageQuota).set({ monthFrom: new Date('2026-03-01T00:00:00Z') })
    await spend(userId, 500, { createdAt: new Date('2026-03-31T23:59:59Z') })
    expect(await usageLimitReached(deps(), userId)).toBe(false)
    await spend(userId, 100, { createdAt: new Date('2026-04-01T00:00:00Z') })
    expect(await usageLimitReached(deps(), userId)).toBe(true)
  })

  it('refuses a managed request in the month window and caps its hold at what is left of the month', async () => {
    await start()
    const { userId } = await seedMember()
    await setUsageQuotas(db, { registeredFiveHourCents: 10_000, registeredSevenDayCents: 10_000 })
    const monthlyLimit = async () => 100
    await spend(userId, 70)

    const holdId = crypto.randomUUID()
    const admitted = await checkManagedInferenceAdmission(
      db,
      deepseekIdentity,
      userId,
      false,
      fixedHold(holdId, 50n * oneCentNanoUsd),
      monthlyLimit,
    )
    expect(admitted.outcome).toBe('allowed')
    const [hold] = await db.select().from(inferenceUsage).where(eq(inferenceUsage.id, holdId))
    expect(hold.costNanoUsd).toBe(30n * oneCentNanoUsd)

    await retainInferenceHold(db, holdId)
    const refused = await checkManagedInferenceAdmission(
      db,
      deepseekIdentity,
      userId,
      false,
      fixedHold(crypto.randomUUID(), oneCentNanoUsd),
      monthlyLimit,
    )
    expect(refused).toMatchObject({ outcome: 'quota-exceeded', decision: { exceededWindow: 'month' } })
  })
})
