/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { deleteModel, getAllModels, resetModelToDefault, updateModel, updateSettings } from '@/dal'
import { resetTestDatabase, seedModelsPayload, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import type { AnyColumn } from 'drizzle-orm'
import type { AnySQLiteTable } from 'drizzle-orm/sqlite-core'
import { SQLiteRemoteSession } from 'drizzle-orm/sqlite-proxy'
import { modelProfilesTable, modelsTable, promptsTable, settingsTable, skillsTable, tasksTable } from '../db/tables'
import { defaultAutomations, hashPrompt } from '../defaults/automations'
import {
  defaultModelProfileOpus55,
  defaultModelProfiles,
  defaultModelProfilesVersion,
  hashModelProfile,
} from '../defaults/model-profiles'
import {
  defaultModelGlm53,
  defaultModelDeepSeekV41Flash,
  defaultModelOpus55,
  defaultModels,
  defaultModelsVersion,
} from '@shared/defaults/models'
import { hashModel, type SharedModel } from '@shared/models'
import { defaultSettings, defaultSettingsVersion, hashSetting } from '../defaults/settings'
import {
  defaultSkillOfficeXlsx,
  defaultSkillWeather,
  defaultSkills,
  defaultSkillManageSkills,
  defaultSkillsVersion,
  hashSkill,
  isContractSkillId,
  isOfficeSkillId,
} from '../defaults/skills'
import { defaultTasks, defaultTasksVersion, hashTask } from '../defaults/tasks'
import { hashValues } from './utils'
import type { ModelsDefaults } from './pick-defaults'
import {
  cleanupRemovedDefaults,
  reconcileDefaults as reconcileDefaultsWith,
  type ReconcileDefaultsOverrides,
  reconcileDefaultsForTable,
  versionMarkerKeys,
} from './reconcile-defaults'
import type { Model, ModelProfile, Prompt } from '@/types'

/** The device ships no lineup, so these tests hand reconcile the seed lineup as the `/config` payload. */
const reconcileDefaults = (
  db: Parameters<typeof reconcileDefaultsWith>[0],
  overrides: ReconcileDefaultsOverrides = {},
) => reconcileDefaultsWith(db, { models: seedModelsPayload, ...overrides })

/** A model id no current default uses — stands in for any retired default. */
const retiredModelId = '019af08a-9836-783d-ab56-39b9fec48af1'

/** Build a fully-populated model row whose stored defaultHash matches its contents. */
const buildRetiredModel = (overrides: Partial<Model> = {}): Model => {
  const base: Model = {
    id: retiredModelId,
    name: 'Retired Model',
    provider: 'thunderbolt',
    model: 'retired-model',
    isSystem: 1,
    enabled: 1,
    isConfidential: 0,
    contextWindow: 131072,
    toolUsage: 1,
    startWithReasoning: 0,
    reasoningEffort: null,
    supportsParallelToolCalls: 0,
    deletedAt: null,
    apiKey: null,
    url: null,
    defaultHash: null,
    vendor: 'mistral',
    description: 'Retired',
    userId: null,
    ...overrides,
  }
  return { ...base, defaultHash: hashModel(base) }
}

/** Build a profile whose stored defaultHash matches its contents. */
const buildRetiredProfile = (overrides: Partial<ModelProfile> = {}): ModelProfile => {
  const base: ModelProfile = {
    modelId: retiredModelId,
    temperature: 0.2,
    maxSteps: 20,
    maxAttempts: 2,
    nudgeThreshold: 6,
    useSystemMessageModeDeveloper: 0,
    providerOptions: null,
    toolsOverride: null,
    linkPreviewsOverride: null,
    chatModeAddendum: null,
    searchModeAddendum: null,
    researchModeAddendum: null,
    citationReinforcementEnabled: 0,
    citationReinforcementPrompt: null,
    nudgeFinalStep: null,
    nudgePreventive: null,
    nudgeRetry: null,
    nudgeSearchFinalStep: null,
    nudgeSearchPreventive: null,
    nudgeSearchRetry: null,
    deletedAt: null,
    defaultHash: null,
    userId: null,
    ...overrides,
  }
  return { ...base, defaultHash: hashModelProfile(base) }
}

beforeAll(async () => {
  await setupTestDatabase()
})

// Also reset before each test — `setupTestDatabase` reconciles defaults into
// the DB, so without this guard the first test picked by --randomize inherits
// pre-populated rows (any raw `db.insert(modelsTable).values(defaultModels[N])`
// then hits a PK conflict). Between-test reset alone doesn't cover that gap.
beforeEach(async () => {
  await resetTestDatabase()
})

afterEach(async () => {
  await resetTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('returning boot before initial sync', () => {
  test('skips read-only default passes while preserving rows, markers, and missing profile repair', async () => {
    const db = getDb()
    await reconcileDefaults(db)

    /** Read persisted defaults in stable order, including their version markers. */
    const snapshot = async () =>
      Promise.all([
        db.select().from(modelsTable).orderBy(modelsTable.id),
        db.select().from(modelProfilesTable).orderBy(modelProfilesTable.modelId),
        db.select().from(tasksTable).orderBy(tasksTable.id),
        db.select().from(skillsTable).orderBy(skillsTable.id),
        db.select().from(settingsTable).orderBy(settingsTable.key),
      ])
    const before = await snapshot()
    await db.delete(modelProfilesTable).where(eq(modelProfilesTable.modelId, defaultModelProfiles[0].modelId))

    // Observe the real transaction's SQL without replacing its behavior.
    const prepareQuery = spyOn(SQLiteRemoteSession.prototype, 'prepareQuery')
    try {
      await reconcileDefaults(db, { initialSyncCompleted: false })

      const queries = prepareQuery.mock.calls.map(([query]) => query.sql)
      expect({
        cleanupModels: queries.filter((query) => query.includes(' from "models" where "models"."deleted_at" is null'))
          .length,
        tasks: queries.filter((query) => query.includes(' from "tasks"')).length,
        skills: queries.filter((query) => query.includes(' from "skills"')).length,
        settings: queries.filter((query) => query.includes(' from "settings"')).length,
      }).toEqual({ cleanupModels: 0, tasks: 0, skills: 1, settings: 1 })
    } finally {
      prepareQuery.mockRestore()
    }

    expect(await snapshot()).toEqual(before)
  })
})

describe('seedModels', () => {
  test('catalog updates and resets preserve effort without treating the model as customized', async () => {
    const db = getDb()
    const original = defaultModels[0]
    await reconcileDefaultsForTable(db, modelsTable, [original], hashModel)
    await updateModel(db, original.id, { reasoningEffort: 'high' })

    const updated = { ...original, name: 'Updated catalog name' }
    await reconcileDefaultsForTable(db, modelsTable, [updated], hashModel)
    const readModel = () => db.select().from(modelsTable).where(eq(modelsTable.id, original.id)).get()
    expect(await readModel()).toMatchObject({
      name: updated.name,
      reasoningEffort: 'high',
      defaultHash: hashModel(updated),
    })

    await resetModelToDefault(db, original.id, original)
    expect(await readModel()).toMatchObject({
      name: original.name,
      reasoningEffort: 'high',
      defaultHash: hashModel(original),
    })
  })

  test('inserts new defaults on first run', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    const models = (await db.select().from(modelsTable)) as Model[]
    expect(models.length).toBe(defaultModels.length)

    for (const defaultModel of defaultModels) {
      const inserted = models.find((m) => m.id === defaultModel.id)
      expect(inserted).toBeDefined()
      // Verify hash was computed during seed
      expect(inserted?.defaultHash).toBeDefined()
      expect(inserted?.defaultHash).toBe(hashModel(inserted!))
    }
  })

  test('updates unmodified rows on re-seed', async () => {
    const db = getDb()
    // First seed
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    // Get an unmodified model
    const model = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModels[0].id)).get()
    expect(model).toBeDefined()

    // Seed again - should be idempotent
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    // Model should still match default
    const modelAfterReseed = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModels[0].id)).get()
    expect(modelAfterReseed?.name).toBe(defaultModels[0].name)
    // Hash should still be computed correctly
    expect(modelAfterReseed?.defaultHash).toBe(hashModel(defaultModels[0]))
  })

  test('preserves user modifications', async () => {
    const db = getDb()
    // First seed
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    // User modifies a model
    const defaultModel = defaultModels[0]
    await db.update(modelsTable).set({ name: 'User Modified Name' }).where(eq(modelsTable.id, defaultModel.id))

    // Seed again with "updated" default
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    // Should NOT be overwritten
    const model = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModel.id)).get()
    expect(model?.name).toBe('User Modified Name')
    // Hash should still be the original default's hash
    expect(model?.defaultHash).toBe(hashModel(defaultModel))
  })

  test('handles mixed scenarios correctly', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    // Scenario 1: User modifies model 0
    await db.update(modelsTable).set({ name: 'User Modified' }).where(eq(modelsTable.id, defaultModels[0].id))

    // Scenario 2: Model 1 stays unmodified
    // Scenario 3: Model 2 is user-deleted via the DAL — this scrubs the row's
    // nullable columns (including defaultHash) via `clearNullableColumns`,
    // which is what distinguishes a user delete from a cleanup soft-delete
    // and prevents the resurrect branch from undoing it.
    await deleteModel(db, defaultModels[2].id)

    // Seed again
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    const models = await db.select().from(modelsTable)

    // Model 0 should keep user modification
    const model0 = models.find((m) => m.id === defaultModels[0].id)
    expect(model0?.name).toBe('User Modified')

    // Model 1 should be updated to latest default
    const model1 = models.find((m) => m.id === defaultModels[1].id)
    expect(model1?.name).toBe(defaultModels[1].name)

    // Model 2 should stay deleted - user deletions are respected
    const model2 = models.find((m) => m.id === defaultModels[2]?.id)
    expect(model2?.deletedAt).not.toBeNull()
  })

  test('soft-deleted models do not appear in getAllModels', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    // Get all models before deletion
    const modelsBefore = await getAllModels(getDb())
    expect(modelsBefore.length).toBe(defaultModels.length)

    // User-delete a model via the DAL (scrubs nullable columns including
    // defaultHash so the resurrect branch treats it as a real user deletion).
    await deleteModel(db, defaultModels[0].id)

    // Get all models after deletion - should not include soft-deleted model
    const modelsAfter = await getAllModels(getDb())
    expect(modelsAfter.length).toBe(defaultModels.length - 1)
    expect(modelsAfter.find((m) => m.id === defaultModels[0].id)).toBeUndefined()

    // Re-seed should not restore the deleted model
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
    const modelsAfterReseed = await getAllModels(getDb())
    expect(modelsAfterReseed.length).toBe(defaultModels.length - 1)
    expect(modelsAfterReseed.find((m) => m.id === defaultModels[0].id)).toBeUndefined()
  })
})

describe('cleanupRemovedDefaults', () => {
  test('soft-deletes retired system model + profile whose hashes still match', async () => {
    const db = getDb()
    await db.insert(modelsTable).values(buildRetiredModel())
    await db.insert(modelProfilesTable).values(buildRetiredProfile())

    await cleanupRemovedDefaults(db, true, defaultModels)

    const model = await db.select().from(modelsTable).where(eq(modelsTable.id, retiredModelId)).get()
    expect(model?.deletedAt).not.toBeNull()
    const profile = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, retiredModelId))
      .get()
    expect(profile?.deletedAt).not.toBeNull()
  })

  test('sweeps retired system rows even when the stored hash no longer matches', async () => {
    const db = getDb()
    // Stored hash deliberately does not match the row contents. Under the old
    // "hash-match required" rule, this row would survive as "user edited" and
    // get stuck permanently once the id was retired from defaults. The updated
    // rule sweeps it anyway — covers the historical `hashModel` field-list
    // changes that produced false-positive "modified" state on unedited rows.
    await db.insert(modelsTable).values({ ...buildRetiredModel(), name: 'User Renamed' })

    await cleanupRemovedDefaults(db, true, defaultModels)

    const model = await db.select().from(modelsTable).where(eq(modelsTable.id, retiredModelId)).get()
    expect(model?.deletedAt).not.toBeNull()
  })

  test('sweeps profile alongside its parent when the parent is a retired system row', async () => {
    const db = getDb()
    // Parent model has a hash mismatch (previously would survive cleanup).
    // Profile hash matches. Under the new rule the parent is swept, and the
    // profile follows because its parent is no longer alive.
    await db.insert(modelsTable).values({ ...buildRetiredModel(), name: 'User Renamed' })
    await db.insert(modelProfilesTable).values(buildRetiredProfile())

    await cleanupRemovedDefaults(db, true, defaultModels)

    const profile = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, retiredModelId))
      .get()
    expect(profile?.deletedAt).not.toBeNull()
  })

  test('leaves current defaults alone', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)

    await cleanupRemovedDefaults(db, true, defaultModels)

    for (const def of defaultModels) {
      const row = await db.select().from(modelsTable).where(eq(modelsTable.id, def.id)).get()
      expect(row?.deletedAt).toBeNull()
    }
  })

  test('leaves user-created rows alone (no defaultHash)', async () => {
    const db = getDb()
    await db.insert(modelsTable).values({ ...buildRetiredModel(), isSystem: 0, defaultHash: null })

    await cleanupRemovedDefaults(db, true, defaultModels)

    const model = await db.select().from(modelsTable).where(eq(modelsTable.id, retiredModelId)).get()
    expect(model?.deletedAt).toBeNull()
  })

  test('no-op when retired row is absent', async () => {
    const db = getDb()
    await cleanupRemovedDefaults(db, true, defaultModels)
    const model = await db.select().from(modelsTable).where(eq(modelsTable.id, retiredModelId)).get()
    expect(model).toBeUndefined()
  })

  test('idempotent — second run does not re-touch deletedAt', async () => {
    const db = getDb()
    await db.insert(modelsTable).values(buildRetiredModel())

    await cleanupRemovedDefaults(db, true, defaultModels)
    const after1 = await db.select().from(modelsTable).where(eq(modelsTable.id, retiredModelId)).get()
    const firstDeletedAt = after1?.deletedAt
    expect(firstDeletedAt).not.toBeNull()

    await cleanupRemovedDefaults(db, true, defaultModels)
    const after2 = await db.select().from(modelsTable).where(eq(modelsTable.id, retiredModelId)).get()
    expect(after2?.deletedAt).toBe(firstDeletedAt!)
  })
})

describe('seedPrompts', () => {
  test('inserts new defaults on first run', async () => {
    const db = getDb()
    // Need models for FK constraint
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
    await reconcileDefaultsForTable(db, promptsTable, defaultAutomations, hashPrompt)

    const prompts = (await db.select().from(promptsTable)) as Prompt[]
    expect(prompts.length).toBe(defaultAutomations.length)

    for (const defaultAutomation of defaultAutomations) {
      const inserted = prompts.find((p) => p.id === defaultAutomation.id)
      expect(inserted).toBeDefined()
      // Verify hash was computed during seed
      expect(inserted?.defaultHash).toBeDefined()
      expect(inserted?.defaultHash).toBe(hashPrompt(inserted!))
    }
  })

  test('updates unmodified prompts on re-seed', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
    await reconcileDefaultsForTable(db, promptsTable, defaultAutomations, hashPrompt)

    // Get an unmodified prompt
    const prompt = await db.select().from(promptsTable).where(eq(promptsTable.id, defaultAutomations[0].id)).get()
    expect(prompt).toBeDefined()

    // Seed again - should be idempotent
    await reconcileDefaultsForTable(db, promptsTable, defaultAutomations, hashPrompt)

    // Prompt should still match default
    const promptAfterReseed = await db
      .select()
      .from(promptsTable)
      .where(eq(promptsTable.id, defaultAutomations[0].id))
      .get()
    expect(promptAfterReseed?.title).toBe(defaultAutomations[0].title)
    // Hash should still be computed correctly
    expect(promptAfterReseed?.defaultHash).toBe(hashPrompt(defaultAutomations[0]))
  })

  test('preserves user modifications', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
    await reconcileDefaultsForTable(db, promptsTable, defaultAutomations, hashPrompt)

    // User modifies a prompt
    const defaultPrompt = defaultAutomations[0]
    await db.update(promptsTable).set({ title: 'User Modified Title' }).where(eq(promptsTable.id, defaultPrompt.id))

    // Seed again
    await reconcileDefaultsForTable(db, promptsTable, defaultAutomations, hashPrompt)

    // Should NOT be overwritten
    const prompt = await db.select().from(promptsTable).where(eq(promptsTable.id, defaultPrompt.id)).get()
    expect(prompt?.title).toBe('User Modified Title')
    // Hash should still be the original default's hash
    expect(prompt?.defaultHash).toBe(hashPrompt(defaultPrompt))
  })
})

/**
 * Defaults the app actually has an opinion about. A null-valued default means
 * something else supplies the value (browser language, region units, the user),
 * and reconcile deliberately leaves those rows absent so the eventual seed is
 * an INSERT — see the null-default branch in `reconcileDefaultsForTable`.
 */
const valuedDefaultSettings = defaultSettings.filter((s) => s.value !== null)
const nullDefaultSettings = defaultSettings.filter((s) => s.value === null)

describe('reconcileDefaultsForTable', () => {
  test('inserts new defaults on first run', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    const settings = await db.select().from(settingsTable)
    expect(settings.length).toBeGreaterThanOrEqual(valuedDefaultSettings.length)

    for (const defaultSetting of valuedDefaultSettings) {
      const inserted = settings.find((s) => s.key === defaultSetting.key)
      expect(inserted).toBeDefined()
      // Verify hash was computed during seed
      expect(inserted?.defaultHash).toBeDefined()
      expect(inserted?.defaultHash).toBe(hashSetting(inserted!))
    }
  })

  test('updates unmodified settings on re-seed', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    // Get an unmodified setting
    const setting = await db.select().from(settingsTable).where(eq(settingsTable.key, defaultSettings[0].key)).get()
    expect(setting).toBeDefined()

    // Seed again - should be idempotent
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    // Setting should still match default
    const settingAfterReseed = await db
      .select()
      .from(settingsTable)
      .where(eq(settingsTable.key, defaultSettings[0].key))
      .get()
    expect(settingAfterReseed?.value).toBe(defaultSettings[0].value)
    // Hash should still be computed correctly
    expect(settingAfterReseed?.defaultHash).toBe(hashSetting(defaultSettings[0]))
  })

  test('preserves user modifications', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    // User modifies a setting
    const defaultSetting = defaultSettings[0]
    await db
      .update(settingsTable)
      .set({ value: 'user_modified_value' })
      .where(eq(settingsTable.key, defaultSetting.key))

    // Seed again
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    // Should NOT be overwritten
    const setting = await db.select().from(settingsTable).where(eq(settingsTable.key, defaultSetting.key)).get()
    expect(setting?.value).toBe('user_modified_value')
    // Hash should still be the original default's hash
    expect(setting?.defaultHash).toBe(hashSetting(defaultSetting))
  })

  test('handles mixed scenarios correctly', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    // Scenario 1: User modifies setting 0
    await db.update(settingsTable).set({ value: 'modified' }).where(eq(settingsTable.key, defaultSettings[0].key))

    // Scenario 2: Setting 1 stays unmodified

    // Seed again
    await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, { keyField: 'key' })

    const settings = await db.select().from(settingsTable)

    // Setting 0 should keep user modification
    const setting0 = settings.find((s) => s.key === defaultSettings[0].key)
    expect(setting0?.value).toBe('modified')

    // Setting 1 should be updated to latest default
    const setting1 = settings.find((s) => s.key === defaultSettings[1].key)
    expect(setting1?.value).toBe(defaultSettings[1].value)
  })

  test('adds defaultHash to settings that lack it', async () => {
    const db = getDb()

    // Create a setting without defaultHash (simulates old data or manual creation)
    await db.insert(settingsTable).values({
      key: 'test_setting_no_hash',
      value: 'some_value',
      updatedAt: null,
      defaultHash: null,
    })

    // Create a default for this setting
    const testDefault = {
      key: 'test_setting_no_hash',
      value: 'default_value',
      updatedAt: null,
      defaultHash: null,
      userId: null,
    }

    // Seed with this default
    await reconcileDefaultsForTable(db, settingsTable, [testDefault], hashSetting, { keyField: 'key' })

    // Should now have a defaultHash
    const setting = await db.select().from(settingsTable).where(eq(settingsTable.key, 'test_setting_no_hash')).get()
    expect(setting?.defaultHash).toBeDefined()
    expect(setting?.defaultHash).toBe(hashSetting(testDefault))
    // Value should be preserved
    expect(setting?.value).toBe('some_value')
  })

  test('preserves user values set via recomputeHash when code default is null', async () => {
    const db = getDb()

    // Use a unique test key to avoid conflicts with defaultSettings
    const testKey = 'test_localization_setting'

    // Simulate the recomputeHash scenario:
    // User accepts localization settings (e.g., distance_unit = "metric")
    // Both value AND defaultHash are set to match (this is what recomputeHash does)
    const userSetValue = 'metric'
    const userSetting = {
      key: testKey,
      value: userSetValue,
      updatedAt: null,
      defaultHash: null,
      userId: null,
    }

    await db.insert(settingsTable).values({
      ...userSetting,
      // This simulates recomputeHash: true - hash matches the user's value
      defaultHash: hashSetting(userSetting),
    })

    // Verify the hash matches (as recomputeHash would set it)
    const beforeReconcile = await db.select().from(settingsTable).where(eq(settingsTable.key, testKey)).get()
    expect(beforeReconcile?.value).toBe(userSetValue)
    expect(beforeReconcile?.defaultHash).toBe(hashSetting(userSetting))

    // Code default has null value (like localization settings)
    const nullDefault = {
      key: testKey,
      value: null,
      updatedAt: null,
      defaultHash: null,
      userId: null,
    }

    // Run reconcile - this previously would overwrite user's "metric" with null
    await reconcileDefaultsForTable(db, settingsTable, [nullDefault], hashSetting, { keyField: 'key' })

    // User's value should be PRESERVED, not overwritten with null
    const afterReconcile = await db.select().from(settingsTable).where(eq(settingsTable.key, testKey)).get()
    expect(afterReconcile?.value).toBe(userSetValue)
    // Hash should remain unchanged
    expect(afterReconcile?.defaultHash).toBe(hashSetting(userSetting))
  })

  test('no-op when defaults array is empty', async () => {
    const db = getDb()
    await reconcileDefaultsForTable(db, settingsTable, [], hashSetting, { keyField: 'key' })

    const settings = await db.select().from(settingsTable)
    expect(settings.length).toBe(0)
  })

  test('canOverwrite=false but canResurrect=true still resurrects a cleanup-shaped soft-delete', async () => {
    const db = getDb()

    // Simulate a pre-THU-637 client's `cleanupRemovedDefaults` having
    // soft-deleted a currently-shipped default: `deletedAt` is set but
    // `defaultHash` still matches the content-minus-deletedAt (cleanup only
    // touches deletedAt). Resurrect must fire on an older-bundle-but-fully
    // -synced device (canOverwrite=false, canResurrect=true), otherwise the
    // row stays deleted for good once `stored.version` catches up.
    const shipped = defaultModels[0]
    await db.insert(modelsTable).values({
      ...shipped,
      deletedAt: '2026-01-01T00:00:00.000Z',
      defaultHash: hashModel(shipped),
    })

    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel, {
      canOverwrite: false,
      canResurrect: true,
    })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, shipped.id)).get()
    expect(row?.deletedAt).toBeNull()
  })

  test('canResurrect=false skips resurrect even for a cleanup-shaped soft-delete', async () => {
    const db = getDb()

    // Sync incomplete + populated table → `canResurrect=false`. The row's
    // "soft-deleted" flag may be a partial-sync artefact of an authoritative
    // retirement; un-deleting would race with cloud state. Leave it, retry
    // on a later boot when sync has settled.
    const shipped = defaultModels[0]
    await db.insert(modelsTable).values({
      ...shipped,
      deletedAt: '2026-01-01T00:00:00.000Z',
      defaultHash: hashModel(shipped),
    })

    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel, {
      canOverwrite: false,
      canResurrect: false,
    })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, shipped.id)).get()
    expect(row?.deletedAt).toBe('2026-01-01T00:00:00.000Z')
  })

  test('canOverwrite=false does not resurrect a user-driven soft-delete', async () => {
    const db = getDb()

    // User-driven `deleteModel` scrubs every nullable column via
    // `clearNullableColumns` — most importantly, `defaultHash` becomes null.
    // The resurrect guard's hash check can't satisfy a null defaultHash, so
    // the user's deletion is preserved regardless of canResurrect.
    const shipped = defaultModels[0]
    await db.insert(modelsTable).values({
      ...shipped,
      name: null,
      model: null,
      description: null,
      vendor: null,
      deletedAt: '2026-01-01T00:00:00.000Z',
      defaultHash: null,
    })

    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel, {
      canOverwrite: false,
      canResurrect: true,
    })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, shipped.id)).get()
    expect(row?.deletedAt).toBe('2026-01-01T00:00:00.000Z')
  })

  test('canOverwrite=false skips overwrites of unedited existing rows', async () => {
    const db = getDb()

    // Row authored by a newer bundle (same id as a current default, but
    // different content, with an authoring hash that matches its content —
    // i.e., it looks "unedited from a newer version's perspective").
    const bundleRow = defaultModels[0]
    const newer: SharedModel = { ...bundleRow, name: 'Newer Bundle Name' }
    await db.insert(modelsTable).values({ ...newer, defaultHash: hashModel(newer) })

    // With canOverwrite=false the older bundle must not touch it.
    await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel, { canOverwrite: false })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, bundleRow.id)).get()
    expect(row?.name).toBe('Newer Bundle Name')
    expect(row?.defaultHash).toBe(hashModel(newer))
  })

  test('still updates when both existing and default values are null', async () => {
    const db = getDb()

    // Setting with null value and matching hash
    const nullSetting = {
      key: 'optional_setting',
      value: null,
      updatedAt: null,
      defaultHash: null,
      userId: null,
    }

    await db.insert(settingsTable).values({
      ...nullSetting,
      defaultHash: hashSetting(nullSetting),
    })

    // Code default also has null value
    const nullDefault = {
      key: 'optional_setting',
      value: null,
      updatedAt: null,
      defaultHash: null,
      userId: null,
    }

    // Run reconcile - should proceed (this is a no-op anyway)
    await reconcileDefaultsForTable(db, settingsTable, [nullDefault], hashSetting, { keyField: 'key' })

    // Value should still be null (no change, but update was allowed)
    const afterReconcile = await db.select().from(settingsTable).where(eq(settingsTable.key, 'optional_setting')).get()
    expect(afterReconcile?.value).toBeNull()
  })

  // Direct return-shape assertions for the `everyBundleRowAtTarget` field.
  // Integration-level tests (marker advance / no advance) cover the wiring
  // downstream; these lock the per-branch flag semantics so a future
  // refactor that flips a polarity fails loudly close to the source.
  describe('everyBundleRowAtTarget', () => {
    test('empty defaults returns vacuous true (no rows to disprove target)', async () => {
      const result = await reconcileDefaultsForTable(getDb(), modelsTable, [], hashModel)
      expect(result).toEqual({ mutated: false, everyBundleRowAtTarget: true })
    })

    test('fresh install seeds all rows → true (all rows now at target)', async () => {
      const result = await reconcileDefaultsForTable(getDb(), modelsTable, defaultModels, hashModel)
      expect(result.mutated).toBe(true)
      expect(result.everyBundleRowAtTarget).toBe(true)
    })

    test('every row already at target with no writes → true', async () => {
      const db = getDb()
      // Seed then run again — second run finds every row already at target.
      await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
      const result = await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
      expect(result.mutated).toBe(false)
      expect(result.everyBundleRowAtTarget).toBe(true)
    })

    test('any user-edited row (hash mismatch) → false', async () => {
      const db = getDb()
      await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
      // Edit one row so its content-hash no longer matches its defaultHash.
      await db.update(modelsTable).set({ name: 'user rename' }).where(eq(modelsTable.id, defaultModels[0].id))
      const result = await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
      expect(result.mutated).toBe(false)
      expect(result.everyBundleRowAtTarget).toBe(false)
    })

    test('missing row with insertMissing=false → false', async () => {
      const result = await reconcileDefaultsForTable(getDb(), modelsTable, defaultModels, hashModel, {
        canOverwrite: false,
        // insertMissing defaults to canOverwrite → false. Rows are missing
        // and we don't seed → not at target.
      })
      expect(result.mutated).toBe(false)
      expect(result.everyBundleRowAtTarget).toBe(false)
    })

    test('canOverwrite=false on populated table → false (unverifiable)', async () => {
      const db = getDb()
      // Seed rows so `existing` rows are present, then re-run with
      // canOverwrite=false. Even though rows are still at target, the flag
      // stays false because the closed gate means we deliberately can't
      // trust our view enough to advance the marker.
      await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
      const result = await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel, {
        canOverwrite: false,
      })
      expect(result.mutated).toBe(false)
      expect(result.everyBundleRowAtTarget).toBe(false)
    })

    test('cleanup-shaped soft-delete + canResurrect=false → false', async () => {
      // Sync-incomplete device: cleanup-shape row (`deletedAt` set,
      // `defaultHash` still matches content) can't be safely resurrected
      // because a peer's authoritative retirement may just be partially
      // synced. Row stays deleted — content isn't at bundle target — flag
      // must flip. Seed the other default rows unedited so the only branch
      // exercised on this pass is the resurrect skip.
      const db = getDb()
      const [soft, ...rest] = defaultModels
      await db.insert(modelsTable).values({
        ...soft,
        deletedAt: '2026-01-01T00:00:00.000Z',
        defaultHash: hashModel(soft),
      })
      for (const other of rest) {
        await db.insert(modelsTable).values({ ...other, defaultHash: hashModel(other) })
      }
      const result = await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel, {
        canOverwrite: true,
        canResurrect: false,
      })
      expect(result.mutated).toBe(false)
      expect(result.everyBundleRowAtTarget).toBe(false)
    })

    test('user-filled null-default setting counts as at-target (wouldOverwriteUserValue branch)', async () => {
      // A user who filled in a null-default via `setValue(..., { recomputeHash:
      // true })` (onboarding pattern for preferred_name / location_* /
      // distance_unit / etc.) creates a row whose stored `defaultHash`
      // matches its user value — passes the user-edit check — but trips
      // `wouldOverwriteUserValue` because the bundle default is null and the
      // row's value isn't. Target IS "user-owned" for those rows; keeping
      // `everyBundleRowAtTarget=true` here lets the settings marker advance
      // on the first THU-677 boot for existing users who ran onboarding
      // instead of stranding them on the slow sync-wait path.
      const db = getDb()
      const target = defaultSettings.find((s) => s.key === 'preferred_name')
      if (!target) {
        throw new Error('fixture drift: `preferred_name` no longer in defaultSettings')
      }
      // User filled in the setting via recomputeHash — value populated, hash
      // matches the user's current content.
      const userFilled = { ...target, value: 'John' }
      await db.insert(settingsTable).values({ ...userFilled, defaultHash: hashSetting(userFilled) })
      // Also seed the other defaults untouched so the only "concerning" row
      // in the pass is the user-filled one.
      for (const other of defaultSettings.filter((s) => s.key !== target.key)) {
        await db.insert(settingsTable).values({ ...other, defaultHash: hashSetting(other) })
      }

      const result = await reconcileDefaultsForTable(db, settingsTable, defaultSettings, hashSetting, {
        keyField: 'key',
      })

      expect(result.mutated).toBe(false)
      // The critical assertion — must not be flipped false by the
      // wouldOverwriteUserValue branch.
      expect(result.everyBundleRowAtTarget).toBe(true)
    })
  })
})

for (const [target, model, name] of [
  [defaultModelOpus55, 'opus-5', 'Opus 5'],
  [defaultModelGlm53, 'glm-5-2', 'GLM 5.2'],
  [defaultModelDeepSeekV41Flash, 'deepseek-v4-flash', 'DeepSeek V4 Flash'],
  [defaultModelDeepSeekV41Flash, 'glm-5-3-flash', 'GLM 5.3 Flash'],
] as const) {
  test(`reconciliation upgrades an edited ${model} row outside the hash gate`, async () => {
    const db = getDb()
    const legacy = { ...target, model, name }
    const edited = { ...legacy, name: 'My model', contextWindow: 123_456, defaultHash: hashModel(legacy) }
    await db.insert(modelsTable).values(edited)
    await db.insert(settingsTable).values({ key: versionMarkerKeys.models, value: String(defaultModelsVersion) })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    expect(await db.select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()).toEqual({
      ...edited,
      providerConnectionId: null,
      reasoningEffort: null,
      model: target.model,
    })
  })
}

describe('Opus data migration', () => {
  const legacyDefault = (): SharedModel => ({
    ...defaultModelOpus55,
    name: 'Opus 4.8',
    model: 'opus-4.8',
    contextWindow: 200_000,
  })

  test('fully upgrades an untouched legacy default and refreshes its lineage hash', async () => {
    const db = getDb()
    const legacyModel = legacyDefault()
    await db.insert(modelsTable).values({
      ...legacyModel,
      defaultHash: hashModel(legacyModel),
    })
    await db.insert(settingsTable).values({
      key: versionMarkerKeys.models,
      value: String(defaultModelsVersion),
    })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    expect(await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()).toEqual({
      ...defaultModelOpus55,
      providerConnectionId: null,
      reasoningEffort: null,
      defaultHash: hashModel(defaultModelOpus55),
    })
  })

  test('preserves custom fields while upgrading the legacy model slug', async () => {
    const db = getDb()
    const legacyModel = legacyDefault()
    const customizedLegacy = {
      ...legacyModel,
      name: 'My customized Opus',
      enabled: 0,
      startWithReasoning: 1,
      contextWindow: 123_456,
      defaultHash: hashModel(legacyModel),
    }
    await db.insert(modelsTable).values(customizedLegacy)
    await db.insert(settingsTable).values({
      key: versionMarkerKeys.models,
      value: String(defaultModelsVersion),
    })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    expect(await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()).toEqual({
      ...customizedLegacy,
      providerConnectionId: null,
      reasoningEffort: null,
      model: defaultModelOpus55.model,
    })
  })

  test('normalizes a legacy OTA default before reconciliation', async () => {
    const db = getDb()
    const legacyModel = legacyDefault()
    await db.insert(modelsTable).values({
      ...legacyModel,
      defaultHash: hashModel(legacyModel),
    })
    await db.insert(settingsTable).values({
      key: versionMarkerKeys.models,
      value: String(defaultModelsVersion),
    })
    const otaVersion = defaultModelsVersion + 1
    const otaModels = defaultModels.map((model) => (model.id === defaultModelOpus55.id ? legacyModel : model))

    await reconcileDefaults(db, { models: { version: otaVersion, data: otaModels, imageSupport: {} } })

    expect(await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()).toEqual({
      ...defaultModelOpus55,
      providerConnectionId: null,
      reasoningEffort: null,
      defaultHash: hashModel(defaultModelOpus55),
    })
    expect(
      await db.select().from(settingsTable).where(eq(settingsTable.key, versionMarkerKeys.models)).get(),
    ).toMatchObject({ value: String(otaVersion) })
  })

  test('resurrects and upgrades a cleanup-shaped legacy row in one boot', async () => {
    const db = getDb()
    const legacyModel = legacyDefault()
    await db.insert(modelsTable).values({
      ...legacyModel,
      deletedAt: '2026-01-01T00:00:00.000Z',
      defaultHash: hashModel(legacyModel),
    })
    await db.insert(settingsTable).values({
      key: versionMarkerKeys.models,
      value: String(defaultModelsVersion),
    })

    await reconcileDefaults(db)

    expect(await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()).toEqual({
      ...defaultModelOpus55,
      providerConnectionId: null,
      reasoningEffort: null,
      defaultHash: hashModel(defaultModelOpus55),
    })
    expect(
      await db.select().from(modelProfilesTable).where(eq(modelProfilesTable.modelId, defaultModelOpus55.id)).get(),
    ).toEqual({
      ...defaultModelProfileOpus55,
      defaultHash: hashModelProfile(defaultModelProfileOpus55),
    })
  })
})

/**
 * Regression tests for THU-637 ("Models are janky"): older-bundle devices used
 * to overwrite rows authored by newer-bundle devices via sync, causing every
 * launch to flap between old/new models. The version gate stops this.
 */
describe('reconcileDefaults version gate (THU-637)', () => {
  const modelsVersionKey = 'defaults_version.models'

  const readStoredModelsVersion = async () => {
    const db = getDb()
    const row = await db.select().from(settingsTable).where(eq(settingsTable.key, modelsVersionKey)).get()
    return row?.value == null ? null : Number(row.value)
  }

  test('fresh install applies bundle defaults and stamps the applied version', async () => {
    const db = getDb()
    await reconcileDefaults(db)

    const models = await db.select().from(modelsTable)
    for (const bundle of defaultModels) {
      expect(models.find((m) => m.id === bundle.id)).toBeDefined()
    }

    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)
  })

  describe('model profiles gate', () => {
    const epoch = defaultModelsVersion + 1_000
    const profile = defaultModelProfiles[0]
    const staleProfile: ModelProfile = { ...profile, temperature: (profile.temperature ?? 0) + 0.5 }

    const readMarker = async (key: string) => {
      const row = await getDb().select().from(settingsTable).where(eq(settingsTable.key, key)).get()
      return row?.value == null ? null : Number(row.value)
    }
    const readTemperature = async () =>
      (await getDb().select().from(modelProfilesTable).where(eq(modelProfilesTable.modelId, profile.modelId)).get())
        ?.temperature
    const seedStaleProfile = (defaultHash: string = hashModelProfile(staleProfile)) =>
      getDb()
        .insert(modelProfilesTable)
        .values({ ...staleProfile, defaultHash })
    const seedMarker = (key: string, version: number) =>
      getDb()
        .insert(settingsTable)
        .values({ key, value: String(version) })

    test('fresh install stamps both markers', async () => {
      await reconcileDefaults(getDb())

      expect(await readMarker(versionMarkerKeys.models)).toBe(defaultModelsVersion)
      expect(await readMarker(versionMarkerKeys.modelProfiles)).toBe(defaultModelProfilesVersion)
    })

    test('an epoch /config version does not stop a profile bump from landing', async () => {
      await seedStaleProfile()
      await seedMarker(versionMarkerKeys.models, epoch)
      await seedMarker(versionMarkerKeys.modelProfiles, defaultModelProfilesVersion - 1)

      await reconcileDefaults(getDb(), { models: { ...seedModelsPayload, version: epoch } })

      expect(await readTemperature()).toBe(profile.temperature)
      expect(await readMarker(versionMarkerKeys.modelProfiles)).toBe(defaultModelProfilesVersion)
      expect(await readMarker(versionMarkerKeys.models)).toBe(epoch)
    })

    test('a closed profiles gate keeps unedited content even when the models version rose', async () => {
      await seedStaleProfile()
      await seedMarker(versionMarkerKeys.models, defaultModelsVersion)
      await seedMarker(versionMarkerKeys.modelProfiles, defaultModelProfilesVersion)

      await reconcileDefaults(getDb(), { models: { ...seedModelsPayload, version: epoch } })

      expect(await readTemperature()).toBe(staleProfile.temperature)
      expect(await readMarker(versionMarkerKeys.models)).toBe(epoch)
    })

    test('a user-edited profile does not strand the models marker or advance the profiles marker', async () => {
      await seedStaleProfile('edited-by-user')
      await getDb()
        .delete(modelProfilesTable)
        .where(sql`${modelProfilesTable.modelId} != ${profile.modelId}`)
      await seedMarker(versionMarkerKeys.models, defaultModelsVersion)

      await reconcileDefaults(getDb(), { models: { ...seedModelsPayload, version: epoch } })

      expect(await readTemperature()).toBe(staleProfile.temperature)
      expect(await readMarker(versionMarkerKeys.models)).toBe(epoch)
    })
  })

  test('older bundle does not downgrade rows authored by a newer version', async () => {
    const db = getDb()

    // Prior application by a newer-version device: rows carry the newer
    // content + matching authoring hash, and stored version is bumped past ours.
    const [bundleRow, ...restBundle] = defaultModels
    const newerRow: SharedModel = { ...bundleRow, name: 'Newer Bundle Name', description: 'from newer' }
    await db.insert(modelsTable).values({ ...newerRow, defaultHash: hashModel(newerRow) })
    for (const other of restBundle) {
      await db.insert(modelsTable).values({ ...other, defaultHash: hashModel(other) })
    }
    await db.insert(settingsTable).values({
      key: modelsVersionKey,
      value: String(defaultModelsVersion + 1),
    })

    await reconcileDefaults(db)

    const preserved = await db.select().from(modelsTable).where(eq(modelsTable.id, bundleRow.id)).get()
    expect(preserved?.name).toBe('Newer Bundle Name')
    expect(preserved?.description).toBe('from newer')
    expect(preserved?.defaultHash).toBe(hashModel(newerRow))

    // Older bundle must not regress the applied version.
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion + 1)
  })

  test('older bundle does not soft-delete future defaults it does not recognize', async () => {
    const db = getDb()

    // Newer version added a system model our bundle does not know about.
    // It synced in with a matching authoring hash. Cleanup would normally
    // remove it (id not in defaultModels, hash matches) — the gate must skip.
    const futureRow = buildRetiredModel()
    await db.insert(modelsTable).values(futureRow)
    await db.insert(settingsTable).values({
      key: modelsVersionKey,
      value: String(defaultModelsVersion + 1),
    })

    await reconcileDefaults(db)

    const alive = await db.select().from(modelsTable).where(eq(modelsTable.id, futureRow.id)).get()
    expect(alive?.deletedAt).toBeNull()
  })

  test('newer bundle upgrades in place and advances the stored version', async () => {
    const db = getDb()

    // Prime with the current bundle, then rewind to look like a prior version.
    await reconcileDefaults(db)
    const targetId = defaultModels[0].id
    const staleRow = { ...defaultModels[0], name: 'stale name' }
    await db
      .update(modelsTable)
      .set({ name: 'stale name', defaultHash: hashModel(staleRow) })
      .where(eq(modelsTable.id, targetId))
    await db
      .update(settingsTable)
      .set({ value: String(defaultModelsVersion - 1) })
      .where(eq(settingsTable.key, modelsVersionKey))

    await reconcileDefaults(db)

    const upgraded = await db.select().from(modelsTable).where(eq(modelsTable.id, targetId)).get()
    expect(upgraded?.name).toBe(defaultModels[0].name)
    expect(upgraded?.defaultHash).toBe(hashModel(defaultModels[0]))
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)
  })

  test('newer bundle updates server-owned model metadata excluded from the user-edit hash', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    await db
      .update(modelsTable)
      .set({ description: 'Confidential chat via Tinfoil' })
      .where(eq(modelsTable.id, defaultModelGlm53.id))
    await db
      .update(settingsTable)
      .set({ value: String(defaultModelsVersion - 1) })
      .where(eq(settingsTable.key, modelsVersionKey))

    await reconcileDefaults(db)

    const upgraded = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelGlm53.id)).get()
    expect(upgraded?.description).toBe('Confidential chat via Thunderbolt')
    expect(upgraded?.provider).toBe('tinfoil')
    expect(upgraded?.isConfidential).toBe(1)
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)
  })

  test('user edits survive under both older and newer bundle passes', async () => {
    const db = getDb()
    await reconcileDefaults(db)

    // User renames a row after the first apply.
    const editedId = defaultModels[0].id
    await db.update(modelsTable).set({ name: 'user-picked name' }).where(eq(modelsTable.id, editedId))

    // Older-bundle pass: rewind stored version — user edit must still survive.
    await db
      .update(settingsTable)
      .set({ value: String(defaultModelsVersion + 1) })
      .where(eq(settingsTable.key, modelsVersionKey))
    await reconcileDefaults(db)

    const stillEdited = await db.select().from(modelsTable).where(eq(modelsTable.id, editedId)).get()
    expect(stillEdited?.name).toBe('user-picked name')
  })

  test('non-numeric stored version routes to UPDATE, not INSERT (no PK conflict)', async () => {
    const db = getDb()

    // Simulate a corrupted / previous-schema value in the version row.
    await db.insert(settingsTable).values({ key: modelsVersionKey, value: 'not-a-number' })

    // readAppliedVersion treats non-numeric as null-version-but-exists → gate opens,
    // upsert must UPDATE the row. If it wrongly INSERTs, this throws on PK conflict.
    await reconcileDefaults(db)

    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)
  })

  test('older bundle does not resurrect defaults its bundle happens to know but the newer version retired', async () => {
    const db = getDb()

    // Newer version has already applied on this account (stored version bumped
    // past our bundle) and has retired one of the defaults our bundle still
    // ships. To exercise the insert branch we seed the *other* defaults but
    // leave the retired one absent — cloud will deliver its soft-delete later.
    const [retired, ...alive] = defaultModels
    for (const other of alive) {
      await db.insert(modelsTable).values({ ...other, defaultHash: hashModel(other) })
    }
    await db.insert(settingsTable).values({
      key: 'defaults_version.models',
      value: String(defaultModelsVersion + 1),
    })

    await reconcileDefaults(db)

    // Our older bundle must not seed the retired id.
    const ghost = await db.select().from(modelsTable).where(eq(modelsTable.id, retired.id)).get()
    expect(ghost).toBeUndefined()
  })

  test('sync-timeout + populated table + no stored version → skip mutations to avoid regressing marker', async () => {
    const db = getDb()

    // Simulate a second device whose initial sync didn't complete: rows for
    // some models are already present (partial sync), but the version marker
    // hasn't been delivered yet. Acting on this partial view would let us
    // downgrade or resurrect rows and regress the stored version once cloud
    // finally delivers it.
    const alive = defaultModels[0]
    const newerContent = { ...alive, name: 'Newer from cloud' }
    await db.insert(modelsTable).values({ ...newerContent, defaultHash: hashModel(newerContent) })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    // The newer-content row must survive intact.
    const preserved = await db.select().from(modelsTable).where(eq(modelsTable.id, alive.id)).get()
    expect(preserved?.name).toBe('Newer from cloud')

    // And the version marker must not be written — that would poison the next
    // boot's gate calculation.
    expect(await readStoredModelsVersion()).toBeNull()
  })

  test('sync-timeout + empty table → still seeds bundle (first-ever install)', async () => {
    // Otherwise a fresh install offline (network flaky, first launch) would
    // boot with zero models.
    const db = getDb()
    await reconcileDefaults(db, { initialSyncCompleted: false })

    const models = await db.select().from(modelsTable)
    expect(models.length).toBe(defaultModels.length)
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)
  })

  test('marker does not advance when reconcile is a pure no-op (all rows user-edited)', async () => {
    const db = getDb()

    // Seed at the current bundle so all rows have their bundle's defaultHash.
    await reconcileDefaults(db)

    // User edits every model row so no update can proceed on the next pass.
    // Also rewind the marker to look like we're catching up from an older
    // stored version — this opens the gate (rawCanOverwrite=true) but the
    // pass will still be a total no-op because every row is now user-edited.
    for (const model of defaultModels) {
      await db
        .update(modelsTable)
        .set({ name: `user-edited ${model.id}` })
        .where(eq(modelsTable.id, model.id))
    }
    await db
      .update(settingsTable)
      .set({ value: String(defaultModelsVersion - 1) })
      .where(eq(settingsTable.key, modelsVersionKey))

    await reconcileDefaults(db)

    // Marker must stay at the rewound value — advancing it here would signal
    // to peers that this version was applied when in fact nothing was written.
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion - 1)
  })

  test('marker advances when reconcile is a no-op but every row is at target (existing-user upgrade)', async () => {
    const db = getDb()

    // Seed at the current bundle so every row has a matching defaultHash.
    // This models the state of a pre-THU-677 device on its first boot after
    // upgrading to this build: the four new markers (models/tasks/skills/
    // settings) don't exist yet, but the rows themselves were already
    // seeded by earlier reconcile runs and their hashes match the bundle.
    await reconcileDefaults(db)

    // Wipe the marker to simulate the pre-THU-677 "no marker written yet"
    // state. The gate stays open (`stored=null → rawCanOverwrite=true`)
    // but reconcile finds every row already at target so `mutated=false`.
    // With the `everyBundleRowAtTarget` result on, the marker still
    // advances — otherwise this device would take the full sync-wait path
    // on every boot forever.
    await db.delete(settingsTable).where(eq(settingsTable.key, modelsVersionKey))

    await reconcileDefaults(db)

    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)
  })

  test('models marker advances when models mutated even if a user has edited a profile', async () => {
    // A user tweaked a model profile (temperature, tools, addenda) — their
    // profile row is hash-mismatched relative to the bundled profile default.
    // A subsequent models bundle bump lands and the models pass mutates the
    // row it targets. Guard must advance the marker on the strength of the
    // models mutation alone; requiring BOTH passes to individually verify
    // would strand the marker permanently for anyone who edited a profile.
    const db = getDb()

    await reconcileDefaults(db)

    // Simulate a user-edited model profile: hash-mismatched relative to its
    // stored `defaultHash` (as would happen after a `updateModelProfile` write
    // that intentionally diverges from the bundle default).
    const targetProfile = defaultModelProfiles[0]
    await db
      .update(modelProfilesTable)
      .set({ temperature: 0.77 })
      .where(eq(modelProfilesTable.modelId, targetProfile.modelId))

    // Rewind stored version and stale one models row so the pass has real
    // work to do (mutated=true), then re-run reconcile.
    const targetModel = defaultModels[0]
    const staleModel = { ...targetModel, name: 'stale' }
    await db
      .update(modelsTable)
      .set({ name: 'stale', defaultHash: hashModel(staleModel) })
      .where(eq(modelsTable.id, targetModel.id))
    await db
      .update(settingsTable)
      .set({ value: String(defaultModelsVersion - 1) })
      .where(eq(settingsTable.key, modelsVersionKey))

    await reconcileDefaults(db)

    // Marker advances because the models pass mutated, even though the
    // profiles pass sees a user-edited row (not at target, not mutated).
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion)

    // User-edited profile stays user-edited (hash mismatch → skip).
    const preservedProfile = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, targetProfile.modelId))
      .get()
    expect(preservedProfile?.temperature).toBe(0.77)
  })

  // Coverage guard for `runGatedPass` (tasks/skills/settings) — the models
  // path has its own dedicated test above. Skills is a good stand-in for the
  // loop because it has multiple rows and its own hashFn/defaults.
  const readStoredSkillsVersion = async () => {
    const db = getDb()
    const row = await db.select().from(settingsTable).where(eq(settingsTable.key, 'defaults_version.skills')).get()
    return row?.value == null ? null : Number(row.value)
  }

  test('runGatedPass advances marker when every skill row is at target and mutated is false', async () => {
    const db = getDb()

    // Seed at the current bundle so every skills row hashes to target.
    await reconcileDefaults(db)

    // Wipe the skills marker to simulate the pre-THU-677 "no marker yet"
    // state for the non-models tables. The gate opens, reconcile finds
    // every row already at target (mutated=false), and the marker must
    // still advance via the `everyBundleRowAtTarget` branch.
    await db.delete(settingsTable).where(eq(settingsTable.key, 'defaults_version.skills'))

    await reconcileDefaults(db)

    expect(await readStoredSkillsVersion()).toBe(defaultSkillsVersion)
  })

  test('runGatedPass does not advance marker when every editable skill row is user-edited', async () => {
    const db = getDb()
    await reconcileDefaults(db)

    // Every editable skill row is user-edited (hash mismatch) and the marker
    // is rewound. Locked contracts remain at target. Reconcile skips
    // each editable row, so `mutated=false` and the marker stays rewound.
    for (const skill of defaultSkills.filter((defaultSkill) => !isContractSkillId(defaultSkill.id))) {
      await db
        .update(skillsTable)
        .set({ label: `user-edited ${skill.id}` })
        .where(eq(skillsTable.id, skill.id))
    }
    await db
      .update(settingsTable)
      .set({ value: String(defaultSkillsVersion - 1) })
      .where(eq(settingsTable.key, 'defaults_version.skills'))

    await reconcileDefaults(db)

    expect(await readStoredSkillsVersion()).toBe(defaultSkillsVersion - 1)
  })

  test('sync-incomplete + populated table + stale stored version → skip mutations', async () => {
    const db = getDb()

    // Populate a row with newer-authored content and a stale marker below the
    // bundle. Before the sync-outcome guard was broadened, this scenario let
    // rawCanOverwrite (bundle > stale-stored) reopen the gate and downgrade
    // rows that cloud may have already advanced past.
    const alive = defaultModels[0]
    const newerContent = { ...alive, name: 'Newer from cloud' }
    await db.insert(modelsTable).values({ ...newerContent, defaultHash: hashModel(newerContent) })
    await db.insert(settingsTable).values({
      key: modelsVersionKey,
      value: String(defaultModelsVersion - 1),
    })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    const preserved = await db.select().from(modelsTable).where(eq(modelsTable.id, alive.id)).get()
    expect(preserved?.name).toBe('Newer from cloud')
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion - 1)
  })

  test('missing profile is inserted even when canOverwriteModels is false (model↔profile 1:1)', async () => {
    const db = getDb()

    // Model row exists locally (from sync, say). Profile row hasn't arrived
    // yet. Stored marker is newer than our bundle, so canOverwriteModels=false.
    // Under strict gating the profile insert would be skipped and the model
    // would boot without its default profile — a runtime hazard. `insertMissing`
    // on the profiles call restores the 1:1 invariant.
    const model = defaultModels[0]
    await db.insert(modelsTable).values({ ...model, defaultHash: hashModel(model) })
    await db.insert(settingsTable).values({
      key: modelsVersionKey,
      value: String(defaultModelsVersion + 1),
    })

    await reconcileDefaults(db)

    const profile = await db.select().from(modelProfilesTable).where(eq(modelProfilesTable.modelId, model.id)).get()
    expect(profile).toBeDefined()
    expect(profile?.deletedAt).toBeNull()
  })

  test('older bundle does not overwrite profiles authored by a newer version', async () => {
    const db = getDb()

    // Seed at the current bundle so profiles get their defaultHash.
    await reconcileDefaults(db)

    // Simulate a newer-version device having tweaked a profile field
    // (temperature) — content matches its authoring hash, so it looks
    // "unedited from the newer bundle's perspective".
    const profileModelId = defaultModels[0].id
    const original = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, profileModelId))
      .get()
    expect(original).toBeDefined()
    const newer = { ...original!, temperature: 0.77 }
    await db
      .update(modelProfilesTable)
      .set({ temperature: 0.77, defaultHash: hashModelProfile(newer) })
      .where(eq(modelProfilesTable.modelId, profileModelId))

    // Rewind stored models version so canOverwriteModels goes false on next pass.
    await db
      .update(settingsTable)
      .set({ value: String(defaultModelsVersion + 1) })
      .where(eq(settingsTable.key, modelsVersionKey))

    await reconcileDefaults(db)

    const preserved = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, profileModelId))
      .get()
    expect(preserved?.temperature).toBe(0.77)
  })

  test('older-bundle-but-fully-synced device resurrects a pre-THU-637 cleanup soft-delete', async () => {
    const db = getDb()

    // Set up the cross-branch race scenario: a pre-THU-637 client soft-
    // deleted a shipped model (cleanup shape — only deletedAt set, content +
    // defaultHash preserved). This device has bundle=V2 but stored=V2 already
    // (marker synced from another combined-PR device), so canOverwrite is
    // closed. initialSyncCompleted defaults to true — sync is settled.
    // Resurrect must still fire so the account recovers.
    const shipped = defaultModels[0]
    await db.insert(modelsTable).values({
      ...shipped,
      deletedAt: '2026-01-01T00:00:00.000Z',
      defaultHash: hashModel(shipped),
    })
    await db.insert(settingsTable).values({
      key: modelsVersionKey,
      value: String(defaultModelsVersion),
    })

    await reconcileDefaults(db)

    const revived = await db.select().from(modelsTable).where(eq(modelsTable.id, shipped.id)).get()
    expect(revived?.deletedAt).toBeNull()
  })

  test('sync-incomplete does not resurrect (may race an authoritative deletion)', async () => {
    const db = getDb()

    // Same cleanup-shaped row, but sync didn't complete this boot. The soft-
    // delete could be a partial-sync artefact of a genuine retirement; acting
    // on our incomplete view risks undoing a legitimate cleanup. Skip and
    // retry on a settled boot.
    const shipped = defaultModels[0]
    await db.insert(modelsTable).values({
      ...shipped,
      deletedAt: '2026-01-01T00:00:00.000Z',
      defaultHash: hashModel(shipped),
    })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    const stillGone = await db.select().from(modelsTable).where(eq(modelsTable.id, shipped.id)).get()
    expect(stillGone?.deletedAt).toBe('2026-01-01T00:00:00.000Z')
  })

  test('sync-incomplete does not soft-delete orphaned profiles (partial-view protection)', async () => {
    const db = getDb()

    // Simulate a partial sync: the parent model looks locally missing (never
    // arrived, or its delete propagated first) while an alive profile row
    // pointing at it sits in local state. Under normal (sync-complete) flow
    // the profile-cleanup loop would soft-delete this orphan; under sync-
    // incomplete the parent may still be alive on cloud and we must stay
    // non-mutating for the profiles table.
    const stubProfile = defaultModelProfiles[0]
    const orphanModelId = 'orphan-parent-id'
    await db.insert(modelProfilesTable).values({
      ...stubProfile,
      modelId: orphanModelId,
      defaultHash: hashModelProfile({ ...stubProfile, modelId: orphanModelId }),
    })

    await reconcileDefaults(db, { initialSyncCompleted: false })

    const profile = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, orphanModelId))
      .get()
    expect(profile?.deletedAt).toBeNull()
  })

  test('OTA that retires a bundle-known model does not strand its profile (fresh device)', async () => {
    const db = getDb()

    // Server retires the first bundle model by omitting it from `data`. On a
    // fresh device the models pass never inserts it; the profiles pass must
    // NOT hit `insertMissing` for its profile — otherwise we'd have a profile
    // row pointing at a model that doesn't exist locally.
    const [retired, ...remaining] = defaultModels
    const otaSource: ModelsDefaults = {
      version: defaultModelsVersion + 1,
      data: [...remaining],
      imageSupport: {},
    }

    await reconcileDefaults(db, { models: otaSource })

    const ghostModel = await db.select().from(modelsTable).where(eq(modelsTable.id, retired.id)).get()
    expect(ghostModel).toBeUndefined()
    const ghostProfile = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, retired.id))
      .get()
    expect(ghostProfile).toBeUndefined()
  })

  test('OTA that retires a bundle-known model does not resurrect its cleanup-soft-deleted profile', async () => {
    const db = getDb()

    // Prime with the current bundle so both model and profile carry their
    // authoring hashes.
    await reconcileDefaults(db)

    // Server ships a higher version that drops the first model.
    // `cleanupRemovedDefaults` will soft-delete both the model and its profile
    // (their content still matches authoring hashes). The profiles pass then
    // runs — with the pre-fix logic it would enter the resurrect branch on
    // the profile (hash match, canResurrect open) and un-delete an orphan.
    const [retired, ...remaining] = defaultModels
    const otaSource: ModelsDefaults = {
      version: defaultModelsVersion + 1,
      data: [...remaining],
      imageSupport: {},
    }

    await reconcileDefaults(db, { models: otaSource })

    const modelRow = await db.select().from(modelsTable).where(eq(modelsTable.id, retired.id)).get()
    expect(modelRow?.deletedAt).not.toBeNull()
    const profileRow = await db
      .select()
      .from(modelProfilesTable)
      .where(eq(modelProfilesTable.modelId, retired.id))
      .get()
    expect(profileRow?.deletedAt).not.toBeNull()
  })

  test('OTA cannot flip isConfidential or provider on a bundle-known id (frozen fields)', async () => {
    const db = getDb()

    // Seed at the current bundle so all rows have their authoring hash.
    await reconcileDefaults(db)

    // Server ships a higher-version payload that flips `isConfidential` and
    // `provider` on an existing bundle-known id, plus a legitimate change to
    // `name` and `description`. Frozen fields must survive; unfrozen ones must
    // still update.
    const target = defaultModels[0]
    const flipped: SharedModel = {
      ...target,
      name: 'Renamed Via OTA',
      description: 'renamed description',
      isConfidential: target.isConfidential === 1 ? 0 : 1,
      provider: target.provider === 'thunderbolt' ? 'openai' : 'thunderbolt',
    }
    const otaSource: ModelsDefaults = {
      version: defaultModelsVersion + 1,
      data: [flipped, ...defaultModels.slice(1)],
      imageSupport: {},
    }

    await reconcileDefaults(db, { models: otaSource })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()
    // Frozen fields keep the original values...
    expect(row?.isConfidential).toBe(target.isConfidential)
    expect(row?.provider).toBe(target.provider)
    // ...while unfrozen fields adopt the OTA payload.
    expect(row?.name).toBe('Renamed Via OTA')
    expect(row?.description).toBe('renamed description')

    // The stored hash must match a hash of the effective (post-freeze) row, or
    // the next reconcile would treat this row as user-edited and never update.
    const effectiveExpected = { ...flipped, isConfidential: target.isConfidential, provider: target.provider }
    expect(row?.defaultHash).toBe(hashModel(effectiveExpected))

    // A follow-up reconcile with the same payload is a no-op on this row.
    await reconcileDefaults(db, { models: otaSource })
    const rowAgain = await db.select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()
    expect(rowAgain?.name).toBe('Renamed Via OTA')
    expect(rowAgain?.defaultHash).toBe(hashModel(effectiveExpected))
  })

  test('an admin model with no bundled profile is inserted without one and advances the marker', async () => {
    const db = getDb()
    const adminId = '019fa11c-0000-7000-b000-abcdefabcdef'
    const adminModel: SharedModel = {
      ...defaultModelOpus55,
      id: adminId,
      name: 'Admin Model',
      model: 'admin-model',
      isSystem: 1,
      defaultHash: null,
    }
    const payload: ModelsDefaults = {
      version: defaultModelsVersion + 1,
      data: [...defaultModels, adminModel],
      imageSupport: {},
    }

    await reconcileDefaults(db, { models: payload })

    expect((await db.select().from(modelsTable).where(eq(modelsTable.id, adminId)).get())?.name).toBe('Admin Model')
    expect(
      await db.select().from(modelProfilesTable).where(eq(modelProfilesTable.modelId, adminId)).get(),
    ).toBeUndefined()
    expect(await readStoredModelsVersion()).toBe(defaultModelsVersion + 1)
  })

  test('no payload leaves rows untouched and runs no cleanup', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const before = await db.select().from(modelsTable)

    await reconcileDefaultsWith(db, { models: null })

    expect(await db.select().from(modelsTable)).toEqual(before)
  })

  test('an admin-only payload is adopted and retires the seed rows', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const adminModel: SharedModel = { ...defaultModelOpus55, id: 'admin-only', name: 'Admin Only', defaultHash: null }

    await reconcileDefaults(db, {
      models: { version: defaultModelsVersion + 1, data: [adminModel], imageSupport: {} },
    })

    const alive = await getAllModels(db)
    expect(alive.map((m) => m.id)).toEqual(['admin-only'])
  })

  test('a re-added row comes back with the user edits after a cleanup', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    await updateModel(db, defaultModelOpus55.id, { name: 'My Opus' })
    const without = defaultModels.filter((m) => m.id !== defaultModelOpus55.id)

    await reconcileDefaults(db, { models: { version: defaultModelsVersion + 1, data: without, imageSupport: {} } })
    expect(await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()).toMatchObject({
      deletedAt: expect.any(String),
    })

    await reconcileDefaults(db, {
      models: { version: defaultModelsVersion + 2, data: defaultModels, imageSupport: {} },
    })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()
    expect(row?.deletedAt).toBeNull()
    expect(row?.name).toBe('My Opus')
  })

  test('a repointed model overwrites an untouched row without marking it Customized', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const repointed = defaultModels.map((m) => (m.id === defaultModelOpus55.id ? { ...m, model: 'opus-6' } : m))

    await reconcileDefaults(db, { models: { version: defaultModelsVersion + 1, data: repointed, imageSupport: {} } })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()
    expect(row?.model).toBe('opus-6')
    expect(hashModel(row as SharedModel)).toBe(row?.defaultHash!)
  })

  test('a payload older than the applied marker does not bring back a removed model', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const without = defaultModels.filter((m) => m.id !== defaultModelOpus55.id)
    await reconcileDefaults(db, { models: { version: defaultModelsVersion + 1, data: without, imageSupport: {} } })

    await reconcileDefaults(db, { models: seedModelsPayload })

    const row = await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()
    expect(row?.deletedAt).toEqual(expect.any(String))
  })

  test('a payload older than the applied marker is a no-op', async () => {
    const db = getDb()
    await reconcileDefaults(db, { models: { ...seedModelsPayload, version: defaultModelsVersion + 1 } })
    const before = await db.select().from(modelsTable)

    await reconcileDefaults(db, { models: { ...seedModelsPayload, version: defaultModelsVersion } })

    expect(await db.select().from(modelsTable)).toEqual(before)
  })
})

describe('widget skill reconciliation', () => {
  test('still re-stamps a legacy widget hash when the sync-incomplete gate skips the skills pass', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const legacy = {
      ...defaultSkillWeather,
      instruction: 'Shipped v4 inline weather instruction',
      enabled: 0,
      pinnedOrder: 4,
    }
    const legacyHash = hashValues([
      legacy.name,
      legacy.label,
      legacy.description,
      legacy.instruction,
      legacy.enabled,
      legacy.pinnedOrder,
      legacy.deletedAt,
    ])
    await db
      .update(skillsTable)
      .set({ ...legacy, defaultHash: legacyHash })
      .where(eq(skillsTable.id, legacy.id))
    const markerBefore = await db
      .select()
      .from(settingsTable)
      .where(eq(settingsTable.key, versionMarkerKeys.skills))
      .get()

    await reconcileDefaults(db, { initialSyncCompleted: false })

    const updated = await db.select().from(skillsTable).where(eq(skillsTable.id, legacy.id)).get()
    expect(updated).toMatchObject({ ...legacy, defaultHash: hashSkill(legacy) })
    expect(await db.select().from(settingsTable).where(eq(settingsTable.key, versionMarkerKeys.skills)).get()).toEqual(
      markerBefore,
    )
  })

  test('upgrades shipped v4 weather to canonical widget instructions on the first v5 pass', async () => {
    const db = getDb()
    const shippedV4Weather = {
      ...defaultSkillWeather,
      instruction: 'Shipped v4 inline weather instruction',
    }
    await db.insert(skillsTable).values({
      ...shippedV4Weather,
      defaultHash: hashValues([
        shippedV4Weather.name,
        shippedV4Weather.label,
        shippedV4Weather.description,
        shippedV4Weather.instruction,
        shippedV4Weather.enabled,
        shippedV4Weather.pinnedOrder,
        shippedV4Weather.deletedAt,
      ]),
    })
    await db.insert(settingsTable).values({
      key: versionMarkerKeys.skills,
      value: String(defaultSkillsVersion - 1),
    })

    await reconcileDefaults(db)

    const updated = await db.select().from(skillsTable).where(eq(skillsTable.id, defaultSkillWeather.id)).get()
    const marker = await db.select().from(settingsTable).where(eq(settingsTable.key, versionMarkerKeys.skills)).get()
    expect(updated?.instruction).toBe(defaultSkillWeather.instruction)
    expect(updated?.pinnedOrder).toBe(defaultSkillWeather.pinnedOrder)
    expect(marker?.value).toBe(String(defaultSkillsVersion))
  })

  test('newer defaults update contract content while preserving enabled and pinned state', async () => {
    const db = getDb()
    await reconcileDefaults(db)

    const staleWidget = { ...defaultSkillWeather, description: 'stale widget contract' }
    await db
      .update(skillsTable)
      .set({
        description: staleWidget.description,
        enabled: 0,
        pinnedOrder: 4,
        defaultHash: hashSkill(staleWidget),
      })
      .where(eq(skillsTable.id, staleWidget.id))
    await db
      .update(settingsTable)
      .set({ value: String(defaultSkillsVersion - 1) })
      .where(eq(settingsTable.key, versionMarkerKeys.skills))

    await reconcileDefaults(db)

    const updated = await db.select().from(skillsTable).where(eq(skillsTable.id, staleWidget.id)).get()
    expect(updated?.description).toBe(defaultSkillWeather.description)
    expect(updated?.enabled).toBe(0)
    expect(updated?.pinnedOrder).toBe(4)
    expect(updated?.defaultHash).toBe(hashSkill({ ...defaultSkillWeather, enabled: 0, pinnedOrder: 4 }))
  })
})

describe('a synced built-in this build does not ship (THU-1575)', () => {
  test('is left untouched by reconciliation, even when the stored version is behind', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const newer = {
      ...defaultSkillManageSkills,
      id: '01996330-0000-7000-8000-000000000099',
      name: 'future-guide',
      instruction: 'From a newer build.',
    }
    const row = { ...newer, defaultHash: hashSkill(newer) }
    await db.insert(skillsTable).values(row)
    await db
      .update(settingsTable)
      .set({ value: String(defaultSkillsVersion - 1) })
      .where(eq(settingsTable.key, versionMarkerKeys.skills))

    await reconcileDefaults(db)

    expect(await db.select().from(skillsTable).where(eq(skillsTable.id, row.id)).get()).toEqual(row)
  })
})

describe('Office skill reconciliation', () => {
  test('a fresh account gets the three Office skills enabled and unpinned', async () => {
    const db = getDb()
    await reconcileDefaults(db)

    const office = (await db.select().from(skillsTable)).filter(({ id }) => isOfficeSkillId(id))
    expect(office.map(({ name, enabled, pinnedOrder }) => ({ name, enabled, pinnedOrder }))).toEqual([
      { name: 'office-docx', enabled: 1, pinnedOrder: null },
      { name: 'office-xlsx', enabled: 1, pinnedOrder: null },
      { name: 'office-pptx', enabled: 1, pinnedOrder: null },
    ])
  })

  test('newer defaults correct a disabled Office skill and keep it disabled', async () => {
    const db = getDb()
    await reconcileDefaults(db)
    const shipped = { ...defaultSkillOfficeXlsx, instruction: 'Shipped Excel instructions with a mistake' }
    await db
      .update(skillsTable)
      .set({ instruction: shipped.instruction, enabled: 0, defaultHash: hashSkill(shipped) })
      .where(eq(skillsTable.id, shipped.id))
    await db
      .update(settingsTable)
      .set({ value: String(defaultSkillsVersion - 1) })
      .where(eq(settingsTable.key, versionMarkerKeys.skills))

    await reconcileDefaults(db)

    const updated = await db.select().from(skillsTable).where(eq(skillsTable.id, shipped.id)).get()
    expect(updated?.instruction).toBe(defaultSkillOfficeXlsx.instruction)
    expect(updated?.enabled).toBe(0)
    expect(updated?.pinnedOrder).toBeNull()
  })
})

/**
 * THU-677 extends the THU-637 version-gate pattern from models to every
 * other reconciled table (tasks, skills, settings). The scenarios
 * per table mirror the models coverage above but at reduced depth — the
 * shared `reconcileDefaultsForTable` and `computeCanOverwrite` behaviour
 * is already exercised by the models suite. Here we prove each table
 * routes through the gate correctly.
 */
describe('reconcileDefaults per-table version gates (THU-677)', () => {
  const readStoredVersion = async (key: string) => {
    const row = await getDb().select().from(settingsTable).where(eq(settingsTable.key, key)).get()
    return row?.value == null ? null : Number(row.value)
  }

  /**
   * Runs the four-scenario gate suite against one id-keyed reconciled table.
   * `Row` is captured per call so `hashFn`, `defaults`, and `editableField`
   * stay correlated — no cross-table casts needed. Settings has a distinct
   * shape (key-keyed) and gets its own `describe` below.
   */
  const describeGateCase = <Row extends { id: string; defaultHash: string | null }>(c: {
    table: string
    versionKey: string
    currentVersion: number
    defaults: readonly Row[]
    hashFn: (row: Row) => string
    dbTable: AnySQLiteTable
    pk: AnyColumn
    editableField: keyof Row & string
  }) => {
    describe(c.table, () => {
      test('fresh install seeds defaults and stamps the applied version', async () => {
        const db = getDb()
        await reconcileDefaults(db)

        const rows = await db.select().from(c.dbTable)
        for (const bundle of c.defaults) {
          expect(rows.find((r) => r.id === bundle.id)).toBeDefined()
        }
        expect(await readStoredVersion(c.versionKey)).toBe(c.currentVersion)
      })

      test('sync-incomplete + populated table → no-op and no marker written', async () => {
        const db = getDb()

        // Populate the table with newer content the cloud may still be
        // delivering. Marker is absent (never arrived). Under the sync-
        // incomplete guard, this device must not seed, overwrite, or stamp.
        const [first, ...rest] = c.defaults
        const newer: Row = { ...first, [c.editableField]: 'from-newer-peer' }
        await db.insert(c.dbTable).values({ ...newer, defaultHash: c.hashFn(newer) })
        for (const row of rest) {
          await db.insert(c.dbTable).values({ ...row, defaultHash: c.hashFn(row) })
        }

        await reconcileDefaults(db, { initialSyncCompleted: false })

        const preserved = (await db.select().from(c.dbTable).where(eq(c.pk, first.id)).get()) as Row | undefined
        expect(preserved?.[c.editableField] as string | undefined).toBe('from-newer-peer')
        expect(await readStoredVersion(c.versionKey)).toBeNull()
      })

      test('newer bundle upgrades in place and advances the stored version', async () => {
        const db = getDb()
        await reconcileDefaults(db)

        // Rewind stored version to look like a prior release; also stale one
        // row so the pass has something to upgrade (otherwise mutated=false
        // and the marker deliberately does not advance).
        const target = c.defaults[0]
        const staleRow: Row = { ...target, [c.editableField]: 'stale' }
        await db
          .update(c.dbTable)
          .set({ [c.editableField]: 'stale', defaultHash: c.hashFn(staleRow) })
          .where(eq(c.pk, target.id))
        await db
          .update(settingsTable)
          .set({ value: String(c.currentVersion - 1) })
          .where(eq(settingsTable.key, c.versionKey))

        await reconcileDefaults(db)

        const upgraded = (await db.select().from(c.dbTable).where(eq(c.pk, target.id)).get()) as Row | undefined
        expect(upgraded?.[c.editableField]).toBe(target[c.editableField])
        expect(await readStoredVersion(c.versionKey)).toBe(c.currentVersion)
      })

      test('older bundle does not downgrade rows authored by a newer version', async () => {
        const db = getDb()

        const target = c.defaults[0]
        const newer: Row = { ...target, [c.editableField]: 'from-newer-bundle' }
        await db.insert(c.dbTable).values({ ...newer, defaultHash: c.hashFn(newer) })
        for (const other of c.defaults.slice(1)) {
          await db.insert(c.dbTable).values({ ...other, defaultHash: c.hashFn(other) })
        }
        await db.insert(settingsTable).values({
          key: c.versionKey,
          value: String(c.currentVersion + 1),
        })

        await reconcileDefaults(db)

        const preserved = (await db.select().from(c.dbTable).where(eq(c.pk, target.id)).get()) as Row | undefined
        expect(preserved?.[c.editableField] as string | undefined).toBe('from-newer-bundle')
        expect(await readStoredVersion(c.versionKey)).toBe(c.currentVersion + 1)
      })
    })
  }

  describeGateCase({
    table: 'tasks',
    versionKey: 'defaults_version.tasks',
    currentVersion: defaultTasksVersion,
    defaults: defaultTasks,
    hashFn: hashTask,
    dbTable: tasksTable,
    pk: tasksTable.id,
    editableField: 'item',
  })
  describeGateCase({
    table: 'skills',
    versionKey: 'defaults_version.skills',
    currentVersion: defaultSkillsVersion,
    defaults: defaultSkills,
    hashFn: hashSkill,
    dbTable: skillsTable,
    pk: skillsTable.id,
    editableField: 'description',
  })

  // Settings gets its own describe because its key-field and default shape
  // differ from the id-keyed tables above.
  describe('settings', () => {
    const key = defaultSettings[0].key

    test('fresh install seeds defaults and stamps the applied version', async () => {
      const db = getDb()
      await reconcileDefaults(db)

      for (const bundle of valuedDefaultSettings) {
        const row = await db.select().from(settingsTable).where(eq(settingsTable.key, bundle.key)).get()
        expect(row).toBeDefined()
      }
      expect(await readStoredVersion('defaults_version.settings')).toBe(defaultSettingsVersion)
    })

    test('leaves null-valued defaults absent so their first seed is an INSERT', async () => {
      // The row is what turns a later seed (browser language, region units)
      // into an UPDATE, which uploads as a PATCH and escapes the create-only
      // guard that stops a fresh device overwriting an established one
      // (GH #1299). No row means that seed is an INSERT, which the guard
      // covers. The marker must still advance — absent IS the target state.
      const db = getDb()
      await reconcileDefaults(db)

      expect(nullDefaultSettings.length).toBeGreaterThan(0)
      for (const bundle of nullDefaultSettings) {
        const row = await db.select().from(settingsTable).where(eq(settingsTable.key, bundle.key)).get()
        expect(row).toBeUndefined()
      }
      expect(await readStoredVersion('defaults_version.settings')).toBe(defaultSettingsVersion)
    })

    test('sync-incomplete + populated table → no-op and no marker written', async () => {
      const db = getDb()

      // Seed one settings row directly (bypassing reconcile) so
      // `hasAnySettingsRow` returns true. That row simulates state the cloud
      // may have already synced (e.g., a user preference); the gate must
      // refuse to seed the bundle defaults on top of it.
      await db.insert(settingsTable).values({ key: 'preferred_name', value: 'cloud-user' })

      await reconcileDefaults(db, { initialSyncCompleted: false })

      const seeded = await db.select().from(settingsTable).where(eq(settingsTable.key, key)).get()
      expect(seeded).toBeUndefined()
      expect(await readStoredVersion('defaults_version.settings')).toBeNull()
    })

    test('newer bundle upgrades in place and advances the stored version', async () => {
      const db = getDb()
      await reconcileDefaults(db)

      // Rewind stored version and stale one row so the pass has something to
      // upgrade (otherwise mutated=false and the marker deliberately does
      // not advance). Target a default whose value is non-null and boolean-ish
      // — `data_collection` — so overwriting doesn't collide with the null-
      // preservation guard on user-set values.
      const target = defaultSettings.find((s) => s.key === 'data_collection')
      if (!target) {
        throw new Error('fixture drift: `data_collection` no longer in defaultSettings')
      }
      const staleRow = { ...target, value: 'stale' }
      await db
        .update(settingsTable)
        .set({ value: 'stale', defaultHash: hashSetting(staleRow) })
        .where(eq(settingsTable.key, target.key))
      await db
        .update(settingsTable)
        .set({ value: String(defaultSettingsVersion - 1) })
        .where(eq(settingsTable.key, 'defaults_version.settings'))

      await reconcileDefaults(db)

      const upgraded = await db.select().from(settingsTable).where(eq(settingsTable.key, target.key)).get()
      expect(upgraded?.value).toBe(target.value)
      expect(await readStoredVersion('defaults_version.settings')).toBe(defaultSettingsVersion)
    })

    test('older bundle does not downgrade rows authored by a newer version', async () => {
      const db = getDb()

      const target = defaultSettings.find((s) => s.value !== null)
      if (!target) {
        throw new Error('fixture drift: defaultSettings has no non-null-value entry')
      }
      const newer = { ...target, value: 'from-newer-bundle' }
      await db.insert(settingsTable).values({ ...newer, defaultHash: hashSetting(newer) })
      await db.insert(settingsTable).values({
        key: 'defaults_version.settings',
        value: String(defaultSettingsVersion + 1),
      })

      await reconcileDefaults(db)

      const preserved = await db.select().from(settingsTable).where(eq(settingsTable.key, target.key)).get()
      expect(preserved?.value).toBe('from-newer-bundle')
      expect(await readStoredVersion('defaults_version.settings')).toBe(defaultSettingsVersion + 1)
    })

    test('marker advances even when a user has filled in null-default settings (pre-THU-677 upgrade path)', async () => {
      // On a pre-THU-677 device where the user filled in `preferred_name`
      // (and similar null-default settings) via onboarding, the settings
      // marker used to get stuck at absent — the `wouldOverwriteUserValue`
      // branch flipped `everyBundleRowAtTarget` to false, so with
      // `mutated=false` the marker never advanced. That kept
      // `hasCurrentDefaultsVersions` returning false on every boot and the
      // returning-boot fast path never activated.
      //
      // Now that the wouldOverwriteUserValue branch treats the row as
      // at-target (user IS the intended target for null-default settings),
      // the marker advances cleanly and the next boot takes the fast path.
      const db = getDb()

      // Seed the bundle defaults so the pre-THU-677 device has all rows.
      // Reconcile no longer lays down null-valued rows, so create the one this
      // test edits the way an older build would have.
      await reconcileDefaults(db)
      await db.insert(settingsTable).values({ key: 'preferred_name', value: null })

      // Simulate the pre-THU-677 state: settings marker doesn't exist yet.
      await db.delete(settingsTable).where(eq(settingsTable.key, 'defaults_version.settings'))

      // User filled in `preferred_name` via onboarding (`setValue(..., {
      // recomputeHash: true })` — the row's `defaultHash` matches its user
      // value, so it passes the user-edit check, but the bundle default has
      // `value: null`).
      const target = defaultSettings.find((s) => s.key === 'preferred_name')
      if (!target) {
        throw new Error('fixture drift: `preferred_name` no longer in defaultSettings')
      }
      const userFilled = { ...target, value: 'John' }
      await db
        .update(settingsTable)
        .set({ value: 'John', defaultHash: hashSetting(userFilled) })
        .where(eq(settingsTable.key, target.key))

      await reconcileDefaults(db)

      // Marker advances despite `mutated=false` — the user-filled null-default
      // row counts as at-target via the wouldOverwriteUserValue branch's
      // updated semantics.
      expect(await readStoredVersion('defaults_version.settings')).toBe(defaultSettingsVersion)

      // The user's value must still be preserved (that's what
      // wouldOverwriteUserValue exists for).
      const preserved = await db.select().from(settingsTable).where(eq(settingsTable.key, target.key)).get()
      expect(preserved?.value).toBe('John')
    })
  })

  test('per-table marker writes do not poison the settings hasAnyRow probe on fresh install', async () => {
    // Regression guard for the intra-transaction ordering hazard: the models/
    // tasks/skills passes each land a marker row in `settingsTable` via
    // `advanceVersionMarker`. If `hasAnySettingsRow` were read inline before
    // the settings block instead of at the top of the transaction, those
    // earlier marker writes would flip the probe to `true` on a fresh install
    // and the settings gate would refuse to seed. Every valued default settings
    // row and the settings marker must land on this pass.
    const db = getDb()
    await reconcileDefaults(db)

    for (const bundle of valuedDefaultSettings) {
      const row = await db.select().from(settingsTable).where(eq(settingsTable.key, bundle.key)).get()
      expect(row).toBeDefined()
    }
    expect(await readStoredVersion('defaults_version.settings')).toBe(defaultSettingsVersion)
  })
})

describe('analytics opt-in (`data_collection` ships on)', () => {
  const key = 'data_collection'
  const shipped = defaultSettings.find((setting) => setting.key === key)
  if (!shipped) {
    throw new Error('fixture drift: `data_collection` no longer in defaultSettings')
  }
  /** What the previous bundle shipped, and so the hash every existing row carries. */
  const previousDefault = { ...shipped, value: 'false' }

  const storedValue = async () =>
    (await getDb().select().from(settingsTable).where(eq(settingsTable.key, key)).get())?.value

  /** Put the account's settings marker one version behind the bundle, as the next default bump does. */
  const rewindSettingsMarker = () =>
    getDb()
      .update(settingsTable)
      .set({ value: String(defaultSettingsVersion - 1) })
      .where(eq(settingsTable.key, 'defaults_version.settings'))

  /** An account from the previous bundle: `value` stored under the old default's hash. */
  const stageAccountFromPreviousBundle = async (value: 'true' | 'false') => {
    await reconcileDefaults(getDb())
    await getDb()
      .update(settingsTable)
      .set({ value, defaultHash: hashSetting(previousDefault) })
      .where(eq(settingsTable.key, key))
    await rewindSettingsMarker()
  }

  test('starts a new account opted in', async () => {
    await reconcileDefaults(getDb())
    expect(await storedValue()).toBe('true')
  })

  test('opts in an existing account that had it off, even one that switched it off itself', async () => {
    await stageAccountFromPreviousBundle('false')
    await reconcileDefaults(getDb())
    expect(await storedValue()).toBe('true')
  })

  // An account that was already on keeps the old default's hash unless reconcile re-stamps it, and an opt-out back
  // to the old default would then read as unedited and be overwritten by the next bump.
  test.each(['false', 'true'] as const)(
    'keeps an opt-out made after the switch through later default bumps (previously %s)',
    async (previousValue) => {
      await stageAccountFromPreviousBundle(previousValue)
      await reconcileDefaults(getDb())
      await updateSettings(getDb(), { data_collection: false })
      await rewindSettingsMarker()
      await reconcileDefaults(getDb())
      expect(await storedValue()).toBe('false')
    },
  )
})

// A missing value means on (`savedMemoriesDefault`), so reconcile must never write a row that could outvote the user.
describe('Saved memories ships no value (`memory_enabled`)', () => {
  const recallKeys = ['memory_enabled', 'session_history_enabled', 'memory_default_notice_seen']

  const storedRow = (key: string) => getDb().select().from(settingsTable).where(eq(settingsTable.key, key)).get()

  /** Put the account's settings marker one version behind the bundle, as the next default bump does. */
  const rewindSettingsMarker = () =>
    getDb()
      .update(settingsTable)
      .set({ value: String(defaultSettingsVersion - 1) })
      .where(eq(settingsTable.key, 'defaults_version.settings'))

  test('writes no recall row for a new account or through a default bump', async () => {
    await reconcileDefaults(getDb())
    await rewindSettingsMarker()
    await reconcileDefaults(getDb())
    for (const key of recallKeys) {
      expect(await storedRow(key)).toBeUndefined()
    }
  })

  test.each(['true', 'false'] as const)('leaves an explicit %s untouched through a default bump', async (value) => {
    await reconcileDefaults(getDb())
    await updateSettings(getDb(), { memory_enabled: value })
    await rewindSettingsMarker()
    await reconcileDefaults(getDb())
    expect((await storedRow('memory_enabled'))?.value).toBe(value)
  })
})

describe('restoring a cleanup-deleted model', () => {
  const deletedAt = '2026-01-01T00:00:00.000Z'
  const reconcileNewer = (changed: SharedModel) =>
    reconcileDefaults(getDb(), {
      models: {
        version: defaultModelsVersion + 1,
        data: defaultModels.map((model) => (model.id === changed.id ? changed : model)),
        imageSupport: {},
      },
    })
  const readOpus = () => getDb().select().from(modelsTable).where(eq(modelsTable.id, defaultModelOpus55.id)).get()

  beforeEach(async () => {
    await getDb()
      .insert(settingsTable)
      .values({ key: versionMarkerKeys.models, value: String(defaultModelsVersion) })
  })

  test('applies the current default to an unedited row it brings back', async () => {
    await getDb()
      .insert(modelsTable)
      .values({ ...defaultModelOpus55, deletedAt, defaultHash: hashModel(defaultModelOpus55) })
    const changed = { ...defaultModelOpus55, contextWindow: 123_000 }

    await reconcileNewer(changed)

    expect(await readOpus()).toMatchObject({ deletedAt: null, contextWindow: 123_000, defaultHash: hashModel(changed) })
  })

  test('brings an edited row back as the user left it', async () => {
    await getDb()
      .insert(modelsTable)
      .values({ ...defaultModelOpus55, name: 'My Opus', deletedAt, defaultHash: hashModel(defaultModelOpus55) })

    await reconcileNewer({ ...defaultModelOpus55, contextWindow: 123_000 })

    expect(await readOpus()).toMatchObject({
      deletedAt: null,
      name: 'My Opus',
      contextWindow: defaultModelOpus55.contextWindow,
    })
  })
})
