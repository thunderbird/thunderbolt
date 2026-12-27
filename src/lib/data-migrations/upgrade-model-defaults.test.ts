/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { modelsTable } from '@/db/tables'
import { defaultModelGlm53, defaultModelDeepSeekV41Flash, defaultModelOpus55 } from '@shared/defaults/models'
import { hashModel, type SharedModel } from '@shared/models'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

import { normalizeModelDefault, upgradeModelDefaults } from './upgrade-model-defaults'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

beforeEach(async () => {
  await resetTestDatabase()
})

/** Seed the shared row id as it looked at some earlier point in its lineage. */
const seedRow = async (overrides: Partial<SharedModel> & { name: string; model: string }) => {
  const row: SharedModel = { ...defaultModelOpus55, ...overrides }
  await getDb()
    .insert(modelsTable)
    .values({ ...row, defaultHash: overrides.defaultHash ?? hashModel(row) })
  return row
}

const readRow = async () => getDb().select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()

describe('upgradeModelDefaults', () => {
  /**
   * THU-843. The row id is reused across renames, so a device stuck on the
   * original slug shows "Sonnet 4.5" *and* appears to have no Opus — one fault,
   * two symptoms. The repair previously only knew about the 4.8 → 5 hop.
   */
  it('moves a row still stranded on the original sonnet slug up to the current Opus', async () => {
    await seedRow({ name: 'Sonnet 4.5', model: 'sonnet-4.5' })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.model).toBe(defaultModelOpus55.model)
    expect(row?.name).toBe(defaultModelOpus55.name)
  })

  it('still handles the 4.8 hop it was written for', async () => {
    await seedRow({ name: 'Opus 4.8', model: 'opus-4.8' })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.model).toBe(defaultModelOpus55.model)
    expect(row?.name).toBe(defaultModelOpus55.name)
  })

  /** The row originally carried the bare slug as its display name. */
  it('replaces the slug-shaped legacy name too', async () => {
    await seedRow({ name: 'sonnet-4.5', model: 'sonnet-4.5' })

    await upgradeModelDefaults(getDb())

    expect((await readRow())?.name).toBe(defaultModelOpus55.name)
  })

  it('keeps a name the user chose while still moving the slug forward', async () => {
    await seedRow({ name: 'My favourite model', model: 'sonnet-4.5' })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.model).toBe(defaultModelOpus55.model)
    expect(row?.name).toBe('My favourite model')
  })

  /**
   * The reason the legacy slugs are enumerated rather than treated as
   * "anything that isn't the current slug": this row is user-editable.
   */
  it('leaves a row the user repointed at their own model alone', async () => {
    await seedRow({ name: 'My local llama', model: 'llama-3.3-70b' })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.model).toBe('llama-3.3-70b')
    expect(row?.name).toBe('My local llama')
  })

  it('does nothing to a row already on the current slug', async () => {
    const seeded = await seedRow({ name: defaultModelOpus55.name, model: defaultModelOpus55.model })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.model).toBe(defaultModelOpus55.model)
    expect(row?.defaultHash).toBe(hashModel(seeded))
  })

  it('does not resurrect a soft-deleted row', async () => {
    await seedRow({ name: 'Sonnet 4.5', model: 'sonnet-4.5', deletedAt: '2026-01-01T00:00:00.000Z' })

    await upgradeModelDefaults(getDb())

    expect((await readRow())?.model).toBe('sonnet-4.5')
  })

  /** An untouched row stays adoptable by reconciliation after the rename. */
  it('restamps the default hash when the row was unmodified', async () => {
    await seedRow({ name: 'Sonnet 4.5', model: 'sonnet-4.5' })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.defaultHash).toBe(hashModel(row as SharedModel))
  })

  /** A modified row keeps its stale hash, so it stays flagged as user-owned. */
  it('leaves the default hash alone when the row was modified', async () => {
    await seedRow({ name: 'Sonnet 4.5', model: 'sonnet-4.5', defaultHash: 'user-edited-since' })

    await upgradeModelDefaults(getDb())

    const row = await readRow()
    expect(row?.model).toBe(defaultModelOpus55.model)
    expect(row?.defaultHash).toBe('user-edited-since')
  })
})

describe('normalizeModelDefault', () => {
  /** Stops a stale defaults payload restoring a retired alias under this id. */
  it('rewrites a legacy payload entry to the current identity', () => {
    const normalized = normalizeModelDefault({ ...defaultModelOpus55, name: 'Sonnet 4.5', model: 'sonnet-4.5' })

    expect(normalized.model).toBe(defaultModelOpus55.model)
    expect(normalized.name).toBe(defaultModelOpus55.name)
  })

  it('leaves a payload entry for a different model untouched', () => {
    const other: SharedModel = { ...defaultModelOpus55, id: 'some-other-id', name: 'Other', model: 'sonnet-4.5' }

    expect(normalizeModelDefault(other)).toEqual(other)
  })
})

// `legacyVendor` is the vendor the row shipped with before the rename. Flash
// moved deepseek → zhipu → deepseek, so an edited Flash row that keeps `zhipu`
// resolves Pi compatibility against the wrong vendor and breaks; seeding the old
// vendor here proves the migration carries it (and the description) to the target.
for (const [target, model, name, legacyVendor] of [
  [defaultModelOpus55, 'opus-5', 'Opus 5', 'anthropic'],
  [defaultModelGlm53, 'glm-5-1', 'GLM 5.1', 'zhipu'],
  [defaultModelGlm53, 'glm-5-2', 'GLM 5.2', 'zhipu'],
  [defaultModelDeepSeekV41Flash, 'deepseek-v4-flash', 'DeepSeek V4 Flash', 'deepseek'],
  [defaultModelDeepSeekV41Flash, 'glm-5-3-flash', 'GLM 5.3 Flash', 'zhipu'],
] as const) {
  const legacyMetadata = { vendor: legacyVendor, description: 'legacy description' }
  describe(`${model} lineage`, () => {
    it('upgrades the legacy slug, name and server metadata while keeping an intact hash', async () => {
      await seedRow({ ...target, ...legacyMetadata, model, name })
      await upgradeModelDefaults(getDb())
      const row = await getDb().select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()
      expect(row).toEqual({
        ...target,
        providerConnectionId: null,
        defaultHash: hashModel(target),
        reasoningEffort: null,
      })
    })

    it('preserves a user name and stale hash while upgrading the slug and vendor', async () => {
      await seedRow({ ...target, ...legacyMetadata, model, name: 'My model', defaultHash: 'user-edited-since' })
      await upgradeModelDefaults(getDb())
      const row = await getDb().select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()
      expect(row).toEqual({
        ...target,
        providerConnectionId: null,
        name: 'My model',
        defaultHash: 'user-edited-since',
        reasoningEffort: null,
      })
    })

    it('leaves a current row and a legacy slug under another id untouched', async () => {
      const current = await seedRow(target)
      const other = await seedRow({ ...target, id: 'other-id', model, name })
      await upgradeModelDefaults(getDb())
      expect(await getDb().select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()).toEqual({
        ...current,
        providerConnectionId: null,
        defaultHash: hashModel(current),
        reasoningEffort: null,
      })
      expect(await getDb().select().from(modelsTable).where(eq(modelsTable.id, other.id)).get()).toEqual({
        ...other,
        providerConnectionId: null,
        defaultHash: hashModel(other),
        reasoningEffort: null,
      })
    })

    it('normalizes legacy payloads, including vendor, while preserving user names', () => {
      expect(normalizeModelDefault({ ...target, ...legacyMetadata, model, name })).toEqual(target)
      expect(normalizeModelDefault({ ...target, ...legacyMetadata, model, name: 'My model' })).toEqual({
        ...target,
        name: 'My model',
      })
    })
  })
}
