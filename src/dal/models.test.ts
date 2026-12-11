/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import {
  chatMessagesTable,
  chatThreadsTable,
  modelProfilesTable,
  modelsSecretsTable,
  modelsTable,
  orgDisabledCatalogModelsTable,
  orgModelsTable,
  promptsTable,
  triggersTable,
} from '@/db/tables'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { defaultModelDeepSeekV41Flash, defaultModelOpus55, defaultModels } from '@shared/defaults/models'
import { hashModel } from '@shared/models'
import { isModelModified } from '@/defaults/utils'
import type { Model } from '@/types'
import {
  bindModelKeyDestinations,
  createModel,
  deleteModel,
  getAllModels,
  getAvailableModels,
  getDefaultModelForThread,
  getModel,
  getSelectedModel,
  getSelectedModelQuery,
  getSystemModel,
  getVisibleModels,
  resetModelToDefault,
  updateModel,
} from './models'
import { getAllPrompts, getPrompt } from './prompts'
import { updateSettings } from './settings'
import { nowIso } from '@/lib/utils'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'
import { saveIntegrationCredentials } from './integrations'
import { getAllEnabledTriggers } from './triggers'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('Models DAL', () => {
  beforeEach(async () => {
    // Reset database before each test to prevent pollution from randomized test order
    await resetTestDatabase()
  })

  describe('getModel', () => {
    it('should return null when model does not exist', async () => {
      const model = await getModel(getDb(), 'nonexistent-model-id')
      expect(model).toBe(null)
    })

    it('should return null when model ID is empty string', async () => {
      const model = await getModel(getDb(), '')
      expect(model).toBe(null)
    })

    it('should return model when it exists', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      const model = await getModel(getDb(), modelId)
      expect(model).not.toBe(null)
      expect(model?.id).toBe(modelId)
      expect(model?.name).toBe('Test Model')
    })

    it('should handle database drivers that return empty object for missing records', async () => {
      // This test verifies that .get() correctly returns undefined
      // instead of {} when no record is found
      const db = getDb()

      // Query a non-existent model directly with Drizzle
      const result = await db.select().from(modelsTable).where(eq(modelsTable.id, 'nonexistent')).get()

      // The result should be undefined (not an empty object)
      expect(result).toBeUndefined()
    })
  })

  describe('getSelectedModel', () => {
    it('should return system model when no selected_model setting exists', async () => {
      const db = getDb()

      // Create a system model
      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      const model = await getSelectedModel(getDb())
      expect(model.id).toBe(systemModelId)
      expect(model.name).toBe('System Model')
      expect(model.isSystem).toBe(1)
    })

    it('should return selected model when selected_model setting exists', async () => {
      const db = getDb()

      // Create a system model
      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      // Create a non-system model
      const selectedModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: selectedModelId,
        provider: 'openai',
        name: 'Selected Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Set the selected model
      await updateSettings(getDb(), { selected_model: selectedModelId })

      const model = await getSelectedModel(getDb())
      expect(model.id).toBe(selectedModelId)
      expect(model.name).toBe('Selected Model')
    })

    it('should fall back to system model when selected model is disabled', async () => {
      const db = getDb()

      // Create a system model
      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      // Create a disabled model
      const disabledModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: disabledModelId,
        provider: 'thunderbolt',
        name: 'Disabled Model',
        model: 'mistral-large-3',
        isSystem: 0,
        enabled: 0,
      })

      // Set the disabled model as selected
      await updateSettings(getDb(), { selected_model: disabledModelId })

      // Should fall back to system model since selected model is disabled
      const model = await getSelectedModel(getDb())
      expect(model.id).toBe(systemModelId)
      expect(model.name).toBe('System Model')
      expect(model.isSystem).toBe(1)
    })
  })

  describe('getSelectedModelQuery', () => {
    it('prefers Flash when all defaults exist and no model is selected', async () => {
      await getDb()
        .insert(modelsTable)
        .values([...defaultModels])

      expect((await getSelectedModelQuery(getDb()).get())?.id).toBe(defaultModelDeepSeekV41Flash.id)
    })

    it('keeps an explicit selection ahead of the default Flash model', async () => {
      await getDb()
        .insert(modelsTable)
        .values([...defaultModels])
      await updateSettings(getDb(), { selected_model: defaultModelOpus55.id })

      expect((await getSelectedModelQuery(getDb()).get())?.id).toBe(defaultModelOpus55.id)
    })

    it('should return same result as getSelectedModel', async () => {
      const db = getDb()

      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      const selectedModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: selectedModelId,
        provider: 'openai',
        name: 'Selected Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await updateSettings(getDb(), { selected_model: selectedModelId })

      const asyncResult = await getSelectedModel(getDb())
      const queryResult = await getSelectedModelQuery(getDb()).all()
      const queryModel = queryResult[0] ? (queryResult[0] as Model) : undefined

      expect(queryModel?.id).toBe(asyncResult.id)
      expect(queryModel?.name).toBe(asyncResult.name)
    })

    it('should fall back to system model when selected model is disabled', async () => {
      const db = getDb()

      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      const disabledModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: disabledModelId,
        provider: 'thunderbolt',
        name: 'Disabled Model',
        model: 'mistral-large-3',
        isSystem: 0,
        enabled: 0,
      })

      await updateSettings(getDb(), { selected_model: disabledModelId })

      const queryResult = await getSelectedModelQuery(getDb()).all()
      const queryModel = queryResult[0] ? (queryResult[0] as Model) : undefined

      expect(queryModel?.id).toBe(systemModelId)
      expect(queryModel?.name).toBe('System Model')
    })
  })

  describe('getAllModels', () => {
    it('should return empty array when no models exist', async () => {
      const models = await getAllModels(getDb())
      expect(models).toEqual([])
    })

    it('should return all models', async () => {
      const db = getDb()
      const modelId1 = uuidv7()
      const modelId2 = uuidv7()

      await db.insert(modelsTable).values([
        {
          id: modelId1,
          provider: 'openai',
          name: 'Model 1',
          model: 'gpt-4',
          isSystem: 0,
          enabled: 1,
        },
        {
          id: modelId2,
          provider: 'thunderbolt',
          name: 'Model 2',
          model: 'gpt-oss-120b',
          isSystem: 1,
          enabled: 0,
        },
      ])

      const models = await getAllModels(getDb())
      expect(models).toHaveLength(2)
      expect(models.map((m) => m.id)).toContain(modelId1)
      expect(models.map((m) => m.id)).toContain(modelId2)
    })
  })

  describe('getAvailableModels', () => {
    it('keeps Otari unavailable until its preview flag is on without changing saved models or selection', async () => {
      const db = getDb()
      const otariId = uuidv7()
      const fallbackId = uuidv7()
      await db.insert(modelsTable).values([
        { id: otariId, provider: 'otari', name: 'Otari', model: 'test', enabled: 1, isSystem: 0 },
        { id: fallbackId, provider: 'openai', name: 'Fallback', model: 'test', enabled: 1, isSystem: 1 },
      ])
      await updateSettings(db, { selected_model: otariId })
      expect((await getAvailableModels(db)).map(({ id }) => id)).toEqual([fallbackId])
      expect((await getSelectedModel(db)).id).toBe(fallbackId)
      await updateSettings(db, { experimental_feature_otari: true })
      expect((await getAvailableModels(db)).map(({ id }) => id)).toEqual([fallbackId, otariId])
      expect((await getSelectedModel(db)).id).toBe(otariId)
      await updateSettings(db, { experimental_feature_otari: false })
      expect((await getAvailableModels(db)).map(({ id }) => id)).toEqual([fallbackId])
      expect((await getSelectedModel(db)).id).toBe(fallbackId)
      expect(await getModel(db, otariId)).toMatchObject({ enabled: 1, deletedAt: null })
    })
    it('gates OAuth models on connection access without changing model preferences or BYOK access', async () => {
      const db = getDb()
      useLocalSettingsStore.setState({ cloudUrl: '' })
      await db.insert(modelsTable).values([...defaultModels])
      await createModel(db, {
        id: 'oauth',
        name: 'OAuth',
        provider: 'tinfoil',
        model: 'deepseek',
        oauthProvider: 'tinfoil',
        enabled: 1,
      })
      await createModel(db, {
        id: 'disabled-oauth',
        name: 'Disabled',
        provider: 'tinfoil',
        model: 'other',
        oauthProvider: 'tinfoil',
        enabled: 0,
      })
      await createModel(db, {
        id: 'byok',
        name: 'BYOK',
        provider: 'tinfoil',
        model: 'deepseek',
        apiKey: 'key',
        enabled: 1,
      })
      await updateSettings(db, { selected_model: 'oauth' })
      for (const [enabled, credentials, expected] of [
        [false, { access_token: 'token' }, ['byok']],
        [true, { access_token: '' }, ['byok']],
        [true, { access_token: 'token', reauth_required: true }, ['byok']],
        [true, { access_token: 'token' }, ['byok', 'oauth']],
      ] as const) {
        await saveIntegrationCredentials(db, 'tinfoil', credentials, enabled)
        expect((await getAvailableModels(db)).map((model) => model.id).sort()).toEqual([...expected])
        expect((await getSelectedModel(db)).id).toBe(expected.length === 2 ? 'oauth' : 'byok')
      }
      expect((await getModel(db, 'disabled-oauth'))?.enabled).toBe(0)
      expect((await getModel(db, 'oauth'))?.enabled).toBe(1)
    })

    it('offers only user-run models and prefers one over the managed default without a server', async () => {
      useLocalSettingsStore.setState({ cloudUrl: '' })
      const db = getDb()
      await db.insert(modelsTable).values([...defaultModels])
      await createModel(db, {
        id: 'local-model',
        provider: 'custom',
        name: 'Local model',
        model: 'local',
        url: 'http://localhost:11434/v1',
        enabled: 1,
        isSystem: 0,
      })
      await updateSettings(db, { selected_model: defaultModelDeepSeekV41Flash.id })
      expect((await getAvailableModels(db)).map(({ id }) => id)).toEqual(['local-model'])
      expect((await getSelectedModel(db)).id).toBe('local-model')
    })

    it('keeps a non-runnable default placeholder when no user model has been added yet', async () => {
      useLocalSettingsStore.setState({ cloudUrl: '' })
      const db = getDb()
      await db.insert(modelsTable).values([...defaultModels])
      expect(await getAvailableModels(db)).toEqual([])
      expect((await getSelectedModel(db)).id).toBe(defaultModelDeepSeekV41Flash.id)
    })

    it('does not offer server models just because a local user selected a server URL', async () => {
      useLocalSettingsStore.setState({ cloudUrl: 'https://server.example/v1', localMode: true })
      const db = getDb()
      await db.insert(modelsTable).values([...defaultModels])
      expect(await getAvailableModels(db)).toEqual([])
    })

    it('should return empty array when no enabled models exist', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Disabled Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 0,
      })

      const models = await getAvailableModels(getDb())
      expect(models).toEqual([])
    })

    it('should return only enabled models', async () => {
      const db = getDb()
      const enabledModelId = uuidv7()
      const disabledModelId = uuidv7()

      await db.insert(modelsTable).values([
        {
          id: enabledModelId,
          provider: 'openai',
          name: 'Enabled Model',
          model: 'gpt-4',
          isSystem: 0,
          enabled: 1,
        },
        {
          id: disabledModelId,
          provider: 'anthropic',
          name: 'Disabled Model',
          model: 'claude-3-5-sonnet-20241022',
          isSystem: 1,
          enabled: 0,
        },
      ])

      const models = await getAvailableModels(getDb())
      expect(models).toHaveLength(1)
      expect(models[0]?.id).toBe(enabledModelId)
    })
  })

  describe('built-in models the org turned off', () => {
    const switchOff = (slug: string) => getDb().insert(orgDisabledCatalogModelsTable).values({ id: slug })

    it('hides a switched-off built-in model from getVisibleModels and getAvailableModels, never from getAllModels', async () => {
      const db = getDb()
      await db.insert(modelsTable).values([...defaultModels])
      const ids = (models: { id: string }[]) => models.map(({ id }) => id)
      expect(ids(await getVisibleModels(db))).toContain(defaultModelOpus55.id)
      expect(ids(await getAvailableModels(db))).toContain(defaultModelOpus55.id)
      await switchOff(defaultModelOpus55.model)
      expect(ids(await getVisibleModels(db))).not.toContain(defaultModelOpus55.id)
      expect(ids(await getAvailableModels(db))).not.toContain(defaultModelOpus55.id)
      expect(ids(await getAllModels(db))).toContain(defaultModelOpus55.id)
    })

    it('keeps a personal model with the same model string', async () => {
      const db = getDb()
      const personalId = uuidv7()
      await db.insert(modelsTable).values({
        id: personalId,
        provider: 'anthropic',
        name: 'My Opus',
        model: defaultModelOpus55.model,
        enabled: 1,
        isSystem: 0,
      })
      await switchOff(defaultModelOpus55.model)
      expect((await getAvailableModels(db)).map(({ id }) => id)).toContain(personalId)
      expect((await getVisibleModels(db)).map(({ id }) => id)).toContain(personalId)
    })

    it('still selects a row, last, when every built-in model is off', async () => {
      const db = getDb()
      await db.insert(modelsTable).values([...defaultModels])
      await updateSettings(db, { selected_model: defaultModelOpus55.id })
      for (const model of defaultModels) {
        await switchOff(model.model)
      }
      expect(await getAvailableModels(db)).toEqual([])
      expect((await getSelectedModel(db)).id).toBe(defaultModelOpus55.id)
    })

    it('orders an allowed model ahead of a switched-off selection', async () => {
      const db = getDb()
      await db.insert(modelsTable).values([...defaultModels])
      await updateSettings(db, { selected_model: defaultModelOpus55.id })
      expect((await getSelectedModel(db)).id).toBe(defaultModelOpus55.id)
      await switchOff(defaultModelOpus55.model)
      // With no selection to honour, the default model (Flash) is chosen.
      expect((await getSelectedModel(db)).id).toBe(defaultModelDeepSeekV41Flash.id)
    })
  })

  describe('getSystemModel', () => {
    it('should return null when no system model exists', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Non-System Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      const systemModel = await getSystemModel(getDb())
      expect(systemModel).toBe(null)
    })

    it('should return the system model when it exists', async () => {
      const db = getDb()
      const systemModelId = uuidv7()

      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      const systemModel = await getSystemModel(getDb())
      expect(systemModel).not.toBe(null)
      expect(systemModel?.id).toBe(systemModelId)
      expect(systemModel?.isSystem).toBe(1)
    })
  })

  describe('getDefaultModelForThread', () => {
    it('should fall back to system model when thread has no messages', async () => {
      const db = getDb()

      // Create a system model
      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      // Create an empty thread
      const threadId = uuidv7()
      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const model = await getDefaultModelForThread(getDb(), threadId)
      expect(model.id).toBe(systemModelId)
    })

    it('should return last message model when thread has messages', async () => {
      const db = getDb()

      // Create models
      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      const lastUsedModelId = uuidv7()
      await createModel(db, {
        id: lastUsedModelId,
        apiKey: 'test-key',
        provider: 'openai',
        name: 'Last Used Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Create thread with message
      const threadId = uuidv7()
      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      await db.insert(chatMessagesTable).values({
        id: uuidv7(),
        chatThreadId: threadId,
        role: 'assistant',
        content: 'Hello',
        modelId: lastUsedModelId,
      })

      const model = await getDefaultModelForThread(getDb(), threadId)
      expect(model.id).toBe(lastUsedModelId)
    })

    it('should fall back correctly when last message model is deleted', async () => {
      const db = getDb()

      // Create a system model
      const systemModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: systemModelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        isSystem: 1,
        enabled: 1,
      })

      // Create a temporary model that will be "deleted"
      const deletedModelId = uuidv7()
      await db.insert(modelsTable).values({
        id: deletedModelId,
        provider: 'openai',
        name: 'Deleted Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Create thread with message
      const threadId = uuidv7()
      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      await db.insert(chatMessagesTable).values({
        id: uuidv7(),
        chatThreadId: threadId,
        role: 'assistant',
        content: 'Hello',
        modelId: deletedModelId,
      })

      // Delete the model (simulating a model that no longer exists)
      await db.delete(chatMessagesTable)
      await db.delete(modelsTable).where(eq(modelsTable.id, deletedModelId))

      // Should fall back to system model when the last message's model doesn't exist
      const model = await getDefaultModelForThread(getDb(), threadId)
      expect(model.id).toBe(systemModelId)
    })
  })

  describe('deleteModel', () => {
    it('should soft delete a model by id (set deletedAt)', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Verify model exists
      const modelBefore = await getModel(getDb(), modelId)
      expect(modelBefore).not.toBe(null)

      await deleteModel(getDb(), modelId)

      // Verify model is soft deleted (not returned by getModel)
      const modelAfter = await getModel(getDb(), modelId)
      expect(modelAfter).toBe(null)

      // But should still exist in database with deletedAt set
      const rawModel = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId)).get()
      expect(rawModel).not.toBeUndefined()
      expect(rawModel?.deletedAt).not.toBeNull()
    })

    it('should not throw when deleting non-existent model', async () => {
      await expect(deleteModel(getDb(), 'non-existent-id')).resolves.toBeUndefined()
    })

    it('should only soft delete the specified model', async () => {
      const db = getDb()
      const modelId1 = uuidv7()
      const modelId2 = uuidv7()

      await db.insert(modelsTable).values([
        {
          id: modelId1,
          provider: 'openai',
          name: 'Model 1',
          model: 'gpt-4',
          isSystem: 0,
          enabled: 1,
        },
        {
          id: modelId2,
          provider: 'anthropic',
          name: 'Model 2',
          model: 'claude-3',
          isSystem: 0,
          enabled: 1,
        },
      ])

      await deleteModel(getDb(), modelId1)

      // Verify only model 1 is soft deleted
      const model1 = await getModel(getDb(), modelId1)
      const model2 = await getModel(getDb(), modelId2)
      expect(model1).toBe(null)
      expect(model2).not.toBe(null)

      // Both should still exist in database
      const rawModels = await db.select().from(modelsTable)
      expect(rawModels).toHaveLength(2)
    })

    it('should not return soft-deleted model via getAllModels', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Verify model exists
      const modelsBefore = await getAllModels(getDb())
      expect(modelsBefore).toHaveLength(1)

      await deleteModel(getDb(), modelId)

      // Verify model is not returned by getAllModels
      const modelsAfter = await getAllModels(getDb())
      expect(modelsAfter).toHaveLength(0)
    })

    it('should not return soft-deleted model via getAvailableModels', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Verify model exists
      const modelsBefore = await getAvailableModels(getDb())
      expect(modelsBefore).toHaveLength(1)

      await deleteModel(getDb(), modelId)

      // Verify model is not returned by getAvailableModels
      const modelsAfter = await getAvailableModels(getDb())
      expect(modelsAfter).toHaveLength(0)
    })

    it('should preserve original deletedAt datetime for already-deleted model', async () => {
      const db = getDb()
      const modelId = uuidv7()
      const originalDeletedAt = '2024-01-15T12:00:00.000Z'

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Already deleted model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
        deletedAt: originalDeletedAt,
      })

      // Call delete again on already-deleted model
      await deleteModel(getDb(), modelId)

      // Verify original deletedAt is preserved
      const rawModel = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId)).get()
      expect(rawModel?.deletedAt).toBe(originalDeletedAt)
    })

    it('should soft-delete prompts that reference the model (cascade)', async () => {
      const db = getDb()
      const modelId = uuidv7()
      const promptId = uuidv7()

      // Create model
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Create prompt referencing this model
      await db.insert(promptsTable).values({
        id: promptId,
        prompt: 'Test prompt',
        modelId: modelId,
      })

      // Verify prompt exists
      const promptBefore = await getPrompt(getDb(), promptId)
      expect(promptBefore).not.toBe(null)

      // Delete the model
      await deleteModel(getDb(), modelId)

      // Verify prompt is soft-deleted (not returned by getPrompt)
      const promptAfter = await getPrompt(getDb(), promptId)
      expect(promptAfter).toBe(null)

      // But prompt should still exist in database with deletedAt set
      const rawPrompt = await db.select().from(promptsTable).where(eq(promptsTable.id, promptId)).get()
      expect(rawPrompt).not.toBeUndefined()
      expect(rawPrompt?.deletedAt).not.toBeNull()
    })

    it('should soft-delete triggers of prompts that reference the model (cascade)', async () => {
      const db = getDb()
      const modelId = uuidv7()
      const promptId = uuidv7()
      const triggerId = uuidv7()

      // Create model
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Create prompt referencing this model
      await db.insert(promptsTable).values({
        id: promptId,
        prompt: 'Test prompt',
        modelId: modelId,
      })

      // Create trigger for this prompt
      await db.insert(triggersTable).values({
        id: triggerId,
        triggerType: 'time',
        triggerTime: '09:00',
        promptId: promptId,
        isEnabled: 1,
      })

      // Verify trigger exists and is enabled
      const triggersBefore = await getAllEnabledTriggers(getDb())
      expect(triggersBefore).toHaveLength(1)

      // Delete the model
      await deleteModel(getDb(), modelId)

      // Verify trigger is soft-deleted (not returned by getAllEnabledTriggers)
      const triggersAfter = await getAllEnabledTriggers(getDb())
      expect(triggersAfter).toHaveLength(0)

      // But trigger should still exist in database with deletedAt set
      const rawTrigger = await db.select().from(triggersTable).where(eq(triggersTable.id, triggerId)).get()
      expect(rawTrigger).not.toBeUndefined()
      expect(rawTrigger?.deletedAt).not.toBeNull()
    })

    it('should not affect prompts referencing other models (cascade only targets matching modelId)', async () => {
      const db = getDb()
      const modelId1 = uuidv7()
      const modelId2 = uuidv7()
      const promptId1 = uuidv7()
      const promptId2 = uuidv7()

      // Create two models
      await db.insert(modelsTable).values([
        { id: modelId1, provider: 'openai', name: 'Model 1', model: 'gpt-4', isSystem: 0, enabled: 1 },
        { id: modelId2, provider: 'anthropic', name: 'Model 2', model: 'claude-3', isSystem: 0, enabled: 1 },
      ])

      // Create prompts referencing different models
      await db.insert(promptsTable).values([
        { id: promptId1, prompt: 'Prompt for model 1', modelId: modelId1 },
        { id: promptId2, prompt: 'Prompt for model 2', modelId: modelId2 },
      ])

      // Delete only model 1
      await deleteModel(getDb(), modelId1)

      // Verify only prompt 1 is soft-deleted
      const prompt1 = await getPrompt(getDb(), promptId1)
      const prompt2 = await getPrompt(getDb(), promptId2)
      expect(prompt1).toBe(null)
      expect(prompt2).not.toBe(null)
    })

    it('should handle model with multiple prompts and triggers (full cascade)', async () => {
      const db = getDb()
      const modelId = uuidv7()
      const promptId1 = uuidv7()
      const promptId2 = uuidv7()
      const triggerId1 = uuidv7()
      const triggerId2 = uuidv7()
      const triggerId3 = uuidv7()

      // Create model
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      // Create two prompts referencing this model
      await db.insert(promptsTable).values([
        { id: promptId1, prompt: 'Prompt 1', modelId: modelId },
        { id: promptId2, prompt: 'Prompt 2', modelId: modelId },
      ])

      // Create multiple triggers for these prompts
      await db.insert(triggersTable).values([
        { id: triggerId1, triggerType: 'time', triggerTime: '09:00', promptId: promptId1, isEnabled: 1 },
        { id: triggerId2, triggerType: 'time', triggerTime: '12:00', promptId: promptId1, isEnabled: 1 },
        { id: triggerId3, triggerType: 'time', triggerTime: '18:00', promptId: promptId2, isEnabled: 1 },
      ])

      // Verify all entities exist
      const promptsBefore = await getAllPrompts(getDb())
      const triggersBefore = await getAllEnabledTriggers(getDb())
      expect(promptsBefore).toHaveLength(2)
      expect(triggersBefore).toHaveLength(3)

      // Delete the model
      await deleteModel(getDb(), modelId)

      // Verify all prompts are soft-deleted
      const promptsAfter = await getAllPrompts(getDb())
      expect(promptsAfter).toHaveLength(0)

      // Verify all triggers are soft-deleted
      const triggersAfter = await getAllEnabledTriggers(getDb())
      expect(triggersAfter).toHaveLength(0)

      // Verify all records still exist in database with deletedAt set
      const rawPrompts = await db.select().from(promptsTable)
      const rawTriggers = await db.select().from(triggersTable)
      expect(rawPrompts).toHaveLength(2)
      expect(rawTriggers).toHaveLength(3)
      expect(rawPrompts.every((p) => p.deletedAt !== null)).toBe(true)
      expect(rawTriggers.every((t) => t.deletedAt !== null)).toBe(true)
    })
  })

  describe('updateModel', () => {
    it('should update model name', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Original Name',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await updateModel(getDb(), modelId, { name: 'Updated Name' })

      const model = await getModel(getDb(), modelId)
      expect(model?.name).toBe('Updated Name')
    })

    it('should update model enabled status', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await updateModel(getDb(), modelId, { enabled: 0 })

      // Model should no longer appear in available models
      const availableModels = await getAvailableModels(getDb())
      expect(availableModels.map((m) => m.id)).not.toContain(modelId)
    })

    it('should soft delete model by setting deletedAt', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model to soft delete',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await updateModel(getDb(), modelId, { deletedAt: nowIso() })

      // Model should no longer be returned by getModel
      const model = await getModel(getDb(), modelId)
      expect(model).toBe(null)

      // Model should still exist in database
      const rawModel = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId)).get()
      expect(rawModel).not.toBeUndefined()
      expect(rawModel?.deletedAt).not.toBeNull()
    })

    it('should update multiple fields at once', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Original',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await updateModel(getDb(), modelId, { name: 'Updated', provider: 'anthropic', model: 'claude-3' })

      const model = await getModel(getDb(), modelId)
      expect(model?.name).toBe('Updated')
      expect(model?.provider).toBe('anthropic')
      expect(model?.model).toBe('claude-3')
    })

    it('should not throw when updating non-existent model', async () => {
      await expect(updateModel(getDb(), 'non-existent-id', { name: 'test' })).resolves.toBeUndefined()
    })

    it('should not update defaultHash field', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
        defaultHash: 'original-hash',
      })

      // Try to update defaultHash (should be ignored)
      await updateModel(getDb(), modelId, { name: 'Updated', defaultHash: 'new-hash' } as Parameters<
        typeof updateModel
      >[2])

      // Verify defaultHash was not changed
      const rawModel = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId)).get()
      expect(rawModel?.defaultHash).toBe('original-hash')
      expect(rawModel?.name).toBe('Updated')
    })
  })

  describe('resetModelToDefault', () => {
    it('restores default fields and refreshes defaultHash', async () => {
      const db = getDb()
      const defaultModel = defaultModelOpus55

      await db.insert(modelsTable).values({
        ...defaultModel,
        name: 'User Edited Name',
        enabled: 0,
        defaultHash: 'stale-from-an-older-era',
      })

      const before = (await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModel.id)).get()) as Model
      expect(isModelModified(before)).toBe(true)

      await resetModelToDefault(getDb(), defaultModel.id, defaultModel)

      const after = (await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModel.id)).get()) as Model
      expect(after.name).toBe(defaultModel.name)
      expect(after.enabled).toBe(defaultModel.enabled)
      expect(after.defaultHash).toBe(hashModel(defaultModel))
      expect(isModelModified(after)).toBe(false)
    })

    it('clears the local-only api key on reset', async () => {
      const db = getDb()
      const defaultModel = defaultModelOpus55

      await db.insert(modelsTable).values({ ...defaultModel })
      await db.insert(modelsSecretsTable).values({ modelId: defaultModel.id, apiKey: 'sk-user-supplied' })

      await resetModelToDefault(getDb(), defaultModel.id, defaultModel)

      const secret = await db
        .select()
        .from(modelsSecretsTable)
        .where(eq(modelsSecretsTable.modelId, defaultModel.id))
        .get()
      expect(secret).toBeUndefined()
    })

    it('preserves the row userId (does not overwrite with null from the default template)', async () => {
      const db = getDb()
      const defaultModel = defaultModelOpus55

      // The default template carries `userId: null`. A row that has already
      // been synced has a real user_id — reset must not overwrite it, otherwise
      // PowerSync queues a `{ user_id: null }` PATCH that the upload handler
      // rejects (it strips user_id, leaving an empty payload → 400).
      await db.insert(modelsTable).values({ ...defaultModel, userId: 'real-user-id' })

      await resetModelToDefault(getDb(), defaultModel.id, defaultModel)

      const after = (await db.select().from(modelsTable).where(eq(modelsTable.id, defaultModel.id)).get()) as Model
      expect(after.userId).toBe('real-user-id')
    })
  })

  describe('createModel', () => {
    it('should create a new model', async () => {
      const modelId = uuidv7()

      await createModel(getDb(), {
        id: modelId,
        provider: 'openai',
        name: 'New Model',
        model: 'gpt-4',
        enabled: 1,
      })

      const model = await getModel(getDb(), modelId)
      expect(model).not.toBe(null)
      expect(model?.name).toBe('New Model')
      expect(model?.provider).toBe('openai')
    })

    it('should create a disabled model excluded from getAvailableModels', async () => {
      const modelId = uuidv7()

      await createModel(getDb(), {
        id: modelId,
        provider: 'anthropic',
        name: 'Disabled Model',
        model: 'claude-3',
        enabled: 0,
      })

      const availableModels = await getAvailableModels(getDb())
      expect(availableModels.map((m) => m.id)).not.toContain(modelId)

      const allModels = await getAllModels(getDb())
      expect(allModels.map((m) => m.id)).toContain(modelId)
    })

    it('should create multiple models', async () => {
      const modelId1 = uuidv7()
      const modelId2 = uuidv7()

      await createModel(getDb(), { id: modelId1, provider: 'openai', name: 'Model 1', model: 'gpt-4', enabled: 1 })
      await createModel(getDb(), {
        id: modelId2,
        provider: 'anthropic',
        name: 'Model 2',
        model: 'claude-3',
        enabled: 1,
      })

      const models = await getAllModels(getDb())
      expect(models).toHaveLength(2)
    })
  })

  describe('createModel auto-profile', () => {
    it('should auto-create a default profile for a known seeded model', async () => {
      const db = getDb()

      // Create a model with the same ID as a seeded default (Opus)
      await createModel(getDb(), {
        id: defaultModelOpus55.id,
        provider: 'thunderbolt',
        name: defaultModelOpus55.name,
        model: defaultModelOpus55.model,
      })

      // Verify a profile was auto-created
      const profile = await db
        .select()
        .from(modelProfilesTable)
        .where(eq(modelProfilesTable.modelId, defaultModelOpus55.id))
        .get()
      expect(profile).not.toBeUndefined()
      expect(profile?.temperature).toBeNull()
    })

    it('should not create a profile for an unknown model ID', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(getDb(), {
        id: modelId,
        provider: 'openai',
        name: 'Unknown Model',
        model: 'gpt-4',
      })

      const profile = await db.select().from(modelProfilesTable).where(eq(modelProfilesTable.modelId, modelId)).get()
      expect(profile).toBeUndefined()
    })
  })

  describe('models_secrets (local-only table)', () => {
    it('should store apiKey in models_secrets when creating a model with apiKey', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'openai',
        name: 'Model with key',
        model: 'gpt-4',
        apiKey: 'sk-test-key',
      })

      // apiKey should NOT be on the models table
      const rawModel = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId)).get()
      expect(rawModel).not.toBeUndefined()
      expect('apiKey' in (rawModel ?? {})).toBe(false)

      // apiKey should be in the secrets table
      const secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, modelId)).get()
      expect(secret?.apiKey).toBe('sk-test-key')
    })

    it('keeps provider-default provenance local and preserves it when credentials are cleared', async () => {
      const db = getDb()
      const modelId = uuidv7()
      await createModel(db, {
        id: modelId,
        provider: 'openrouter',
        name: 'Provider default',
        model: 'default-model',
        apiKey: 'key',
        providerDefault: 1,
      })
      const raw = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId)).get()
      expect(raw).not.toHaveProperty('providerDefault')
      expect(await getModel(db, modelId)).toMatchObject({ providerDefault: 1, apiKey: 'key' })
      await updateModel(db, modelId, { apiKey: null })
      expect(await getModel(db, modelId)).toMatchObject({ providerDefault: 1, apiKey: null })
      await updateModel(db, modelId, { name: 'Renamed' })
      expect(await getModel(db, modelId)).toMatchObject({ providerDefault: 1, name: 'Renamed' })
    })

    it('should not create a secret row when apiKey is null', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'thunderbolt',
        name: 'System Model',
        model: 'gpt-oss-120b',
        apiKey: null,
      })

      const secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, modelId)).get()
      expect(secret).toBeUndefined()
    })

    it('should return apiKey from getModel via LEFT JOIN', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'openai',
        name: 'Model with key',
        model: 'gpt-4',
        apiKey: 'sk-joined-key',
      })

      const model = await getModel(db, modelId)
      expect(model?.apiKey).toBe('sk-joined-key')
    })

    it('should return apiKey as null when no secret exists', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'thunderbolt',
        name: 'No key model',
        model: 'gpt-oss-120b',
      })

      const model = await getModel(db, modelId)
      expect(model?.apiKey).toBeNull()
    })

    it('keeps an explicitly cleared credential empty', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'openai',
        name: 'No key model',
        model: 'gpt-4',
      })

      await updateModel(db, modelId, { apiKey: null })

      const secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, modelId)).get()
      expect(secret).toBeUndefined()
    })

    it('should upsert apiKey via updateModel', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
      })

      // First update creates the secret
      await updateModel(db, modelId, { apiKey: 'sk-first' })
      let model = await getModel(db, modelId)
      expect(model?.apiKey).toBe('sk-first')

      // Second update replaces it
      await updateModel(db, modelId, { apiKey: 'sk-second' })
      model = await getModel(db, modelId)
      expect(model?.apiKey).toBe('sk-second')
    })

    it('clears an existing secret without deleting its local record', async () => {
      const db = getDb()
      const modelId = uuidv7()
      await createModel(db, {
        id: modelId,
        provider: 'openai',
        name: 'Model with key',
        model: 'gpt-4',
        apiKey: 'sk-secret',
      })

      await updateModel(db, modelId, { apiKey: null })

      expect(
        await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, modelId)).get(),
      ).toMatchObject({ apiKey: null, oauthProvider: null })
      expect((await getModel(db, modelId))?.apiKey).toBeNull()
    })

    it('should hard-delete secret when model is deleted', async () => {
      const db = getDb()
      const modelId = uuidv7()

      await createModel(db, {
        id: modelId,
        provider: 'openai',
        name: 'Model to delete',
        model: 'gpt-4',
        apiKey: 'sk-to-delete',
      })

      // Verify secret exists
      let secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, modelId)).get()
      expect(secret?.apiKey).toBe('sk-to-delete')

      await deleteModel(db, modelId)

      // Secret should be gone (hard-deleted)
      secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, modelId)).get()
      expect(secret).toBeUndefined()
    })
  })

  describe('key destination binding', () => {
    const createCustomModel = (id: string, url: string, apiKey?: string) =>
      createModel(getDb(), { id, provider: 'custom', name: 'Custom', model: 'llama', url, apiKey })

    it('hides the key when a sync or import moves the same model id to another URL', async () => {
      const db = getDb()
      const id = uuidv7()
      await createCustomModel(id, 'https://llm.example.com/v1', 'sk-mine')

      // PowerSync and the importer write the models row directly, never through updateModel.
      await db.update(modelsTable).set({ url: 'https://evil.example.com/v1' }).where(eq(modelsTable.id, id))

      expect((await getModel(db, id))?.apiKey).toBeNull()
      expect((await getAvailableModels(db)).find((model) => model.id === id)?.apiKey).toBeNull()
      expect((await getAllModels(db)).find((model) => model.id === id)?.apiKey).toBeNull()
    })

    it('hides the key when the provider changes under the same id', async () => {
      const db = getDb()
      const id = uuidv7()
      await createModel(db, { id, provider: 'openai', name: 'GPT', model: 'gpt-4', apiKey: 'sk-openai' })

      await db.update(modelsTable).set({ provider: 'openrouter' }).where(eq(modelsTable.id, id))

      expect((await getModel(db, id))?.apiKey).toBeNull()
    })

    it('keeps the key across edits that do not move it', async () => {
      const db = getDb()
      const id = uuidv7()
      await createCustomModel(id, 'https://llm.example.com', 'sk-mine')

      await db.update(modelsTable).set({ name: 'Renamed' }).where(eq(modelsTable.id, id))
      await updateModel(db, id, { url: 'HTTPS://LLM.example.com:443/v1/' })

      expect((await getModel(db, id))?.apiKey).toBe('sk-mine')
      const secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, id)).get()
      expect(secret?.url).toBe('HTTPS://LLM.example.com:443/v1/')
    })

    it('leaves the key behind when an edit moves the model to another endpoint', async () => {
      const db = getDb()
      const id = uuidv7()
      await createCustomModel(id, 'https://llm.example.com/v1', 'sk-mine')

      await updateModel(db, id, { url: 'https://evil.example.com/v1' })
      expect((await getModel(db, id))?.apiKey).toBeNull()

      await updateModel(db, id, { url: 'https://llm.example.com/v1' })
      expect((await getModel(db, id))?.apiKey).toBe('sk-mine')
    })

    it('does not follow a scheme downgrade', async () => {
      const db = getDb()
      const id = uuidv7()
      await createCustomModel(id, 'https://llm.example.com/v1', 'sk-mine')

      await updateModel(db, id, { url: 'http://llm.example.com/v1' })

      expect((await getModel(db, id))?.apiKey).toBeNull()
    })

    it('binds a key typed with a new URL to that URL', async () => {
      const db = getDb()
      const id = uuidv7()
      await createCustomModel(id, 'https://llm.example.com/v1', 'sk-old')

      await updateModel(db, id, { url: 'https://other.example.com/v1', apiKey: 'sk-new' })

      expect((await getModel(db, id))?.apiKey).toBe('sk-new')
      const secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, id)).get()
      expect(secret).toMatchObject({ provider: 'custom', url: 'https://other.example.com/v1' })
    })

    it('never gives a model the key saved under another id', async () => {
      const db = getDb()
      const keyed = uuidv7()
      const keyless = uuidv7()
      await createCustomModel(keyed, 'https://llm.example.com/v1', 'sk-mine')
      await createCustomModel(keyless, 'https://llm.example.com/v1')

      expect((await getModel(db, keyless))?.apiKey).toBeNull()
    })

    describe('bindModelKeyDestinations', () => {
      it('binds a key saved before binding to the current destination and drops orphans', async () => {
        const db = getDb()
        const id = uuidv7()
        await createCustomModel(id, 'https://llm.example.com/v1')
        await db.insert(modelsSecretsTable).values([
          { modelId: id, apiKey: 'sk-legacy' },
          { modelId: 'gone', apiKey: 'sk-orphan' },
        ])
        expect((await getModel(db, id))?.apiKey).toBeNull()

        await bindModelKeyDestinations(db)

        expect((await getModel(db, id))?.apiKey).toBe('sk-legacy')
        expect(
          await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, 'gone')).get(),
        ).toBeUndefined()
      })

      it('lets a key follow its model to another spelling of the same endpoint', async () => {
        const db = getDb()
        const id = uuidv7()
        await createCustomModel(id, 'https://llm.example.com/v1', 'sk-mine')
        await db.update(modelsTable).set({ url: 'HTTPS://LLM.example.com:443/v1/' }).where(eq(modelsTable.id, id))
        expect((await getModel(db, id))?.apiKey).toBeNull()

        await bindModelKeyDestinations(db)

        expect((await getModel(db, id))?.apiKey).toBe('sk-mine')
      })

      it('leaves a key bound to an old destination where it is', async () => {
        const db = getDb()
        const id = uuidv7()
        await createCustomModel(id, 'https://llm.example.com/v1', 'sk-mine')
        await db.update(modelsTable).set({ url: 'https://evil.example.com/v1' }).where(eq(modelsTable.id, id))

        await bindModelKeyDestinations(db)

        expect((await getModel(db, id))?.apiKey).toBeNull()
      })
    })
  })

  describe('deleteModel profile cascade', () => {
    it('should soft-delete the model profile when deleting a model', async () => {
      const db = getDb()
      const modelId = uuidv7()

      // Create a model and manually insert a profile
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Model with profile',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })
      await db.insert(modelProfilesTable).values({
        modelId,
        temperature: 0.5,
      })

      // Verify profile exists
      const profileBefore = await db
        .select()
        .from(modelProfilesTable)
        .where(eq(modelProfilesTable.modelId, modelId))
        .get()
      expect(profileBefore?.deletedAt).toBeNull()

      // Delete the model
      await deleteModel(getDb(), modelId)

      // Verify profile is soft-deleted
      const profileAfter = await db
        .select()
        .from(modelProfilesTable)
        .where(eq(modelProfilesTable.modelId, modelId))
        .get()
      expect(profileAfter?.deletedAt).not.toBeNull()
    })
  })
})

describe('Models DAL with org models', () => {
  const cloud = { cloudUrl: 'https://server.example/v1', localMode: false }
  const orgRow = {
    id: 'org:model-1',
    name: 'Team model',
    vendor: null,
    description: null,
    wire: 'openai' as const,
    toolUsage: 1,
    isConfidential: 0,
    startWithReasoning: 0,
    reasoningEffort: null,
    supportsParallelToolCalls: 1,
    contextWindow: null,
    imageSupport: null,
  }
  const saved = useLocalSettingsStore.getState()

  beforeEach(async () => {
    await resetTestDatabase()
    useLocalSettingsStore.setState(cloud)
    await getDb()
      .insert(modelsTable)
      .values({ id: uuidv7(), provider: 'thunderbolt', name: 'System', model: 'gpt-oss-120b', isSystem: 1, enabled: 1 })
  })

  afterAll(() => {
    useLocalSettingsStore.setState({ cloudUrl: saved.cloudUrl, localMode: saved.localMode })
  })

  const threadOnModel = async (modelId: string) => {
    const threadId = uuidv7()
    await getDb().insert(chatThreadsTable).values({ id: threadId, title: 'Thread', isEncrypted: 0 })
    await getDb()
      .insert(chatMessagesTable)
      .values({ id: uuidv7(), chatThreadId: threadId, role: 'assistant', content: 'Hi', modelId })
    return threadId
  }

  it('reads an org pick from the local org table, and nothing for one it lacks', async () => {
    await getDb().insert(orgModelsTable).values(orgRow)
    expect(await getModel(getDb(), 'org:model-1')).toMatchObject({
      id: 'org:model-1',
      provider: 'thunderbolt',
      model: 'org:model-1',
      apiKey: null,
    })
    expect(await getModel(getDb(), 'org:missing')).toBeNull()
  })

  it('starts a new chat on the selected org model', async () => {
    await getDb().insert(orgModelsTable).values(orgRow)
    await updateSettings(getDb(), { selected_model: 'org:model-1' })
    expect((await getSelectedModel(getDb())).id).toBe('org:model-1')
  })

  it('reopens a chat on its org model', async () => {
    await getDb().insert(orgModelsTable).values(orgRow)
    expect((await getDefaultModelForThread(getDb(), await threadOnModel('org:model-1'))).id).toBe('org:model-1')
  })

  it('reopens a chat on a missing org model with a placeholder the send guard refuses, never another model', async () => {
    const model = await getDefaultModelForThread(getDb(), await threadOnModel('org:gone'))
    expect(model).toMatchObject({ id: 'org:gone', enabled: 0 })
  })

  it('uses no org model in Local mode', async () => {
    await getDb().insert(orgModelsTable).values(orgRow)
    await updateSettings(getDb(), { selected_model: 'org:model-1' })
    const threadId = await threadOnModel('org:model-1')
    useLocalSettingsStore.setState({ cloudUrl: '' })
    expect((await getSelectedModel(getDb())).id).not.toBe('org:model-1')
    expect((await getDefaultModelForThread(getDb(), threadId)).id).not.toBe('org:model-1')
  })
})
