/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { chatThreadsTable, modelsTable, promptsTable, triggersTable } from '@/db/tables'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { defaultAutomations, hashPrompt } from '../defaults/automations'
import { defaultModels } from '@shared/defaults/models'
import { hashModel } from '@shared/models'
import { reconcileDefaultsForTable } from '../lib/reconcile-defaults'
import { nowIso } from '@/lib/utils'
import {
  createAutomation,
  getAutomationsPage,
  getAllPrompts,
  getTriggerPromptForThread,
  resetAutomationToDefault,
} from './prompts'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'
import { type Prompt } from '@/types'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('Prompts DAL', () => {
  beforeEach(async () => {
    // Reset database before each test to prevent pollution from randomized test order
    await resetTestDatabase()
  })

  describe('getAllPrompts', () => {
    it('should return empty array when no prompts exist', async () => {
      const prompts = await getAllPrompts(getDb())
      expect(prompts).toEqual([])
    })

    it('should return all prompts when no search query provided', async () => {
      const db = getDb()
      const promptId1 = uuidv7()
      const promptId2 = uuidv7()

      const modelId = uuidv7()
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await db.insert(promptsTable).values([
        {
          id: promptId1,
          prompt: 'First prompt',
          modelId: modelId,
        },
        {
          id: promptId2,
          prompt: 'Second prompt',
          modelId: modelId,
        },
      ])

      const prompts = await getAllPrompts(getDb())
      expect(prompts).toHaveLength(2)
      expect(prompts.map((p) => p.id)).toContain(promptId1)
      expect(prompts.map((p) => p.id)).toContain(promptId2)
    })

    it('should filter by search query', async () => {
      const db = getDb()
      const promptId1 = uuidv7()
      const promptId2 = uuidv7()

      const modelId = uuidv7()
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await db.insert(promptsTable).values([
        {
          id: promptId1,
          prompt: 'Write a story about cats',
          modelId: modelId,
        },
        {
          id: promptId2,
          prompt: 'Write a story about dogs',
          modelId: modelId,
        },
      ])

      const prompts = await getAllPrompts(getDb(), 'cats')
      expect(prompts).toHaveLength(1)
      expect(prompts[0]?.id).toBe(promptId1)
    })

    it('should return empty array when no prompts match search query', async () => {
      const db = getDb()
      const promptId = uuidv7()

      const modelId = uuidv7()
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await db.insert(promptsTable).values({
        id: promptId,
        prompt: 'Write a story about cats',
        modelId: modelId,
      })

      const prompts = await getAllPrompts(getDb(), 'dogs')
      expect(prompts).toEqual([])
    })
  })

  describe('getTriggerPromptForThread', () => {
    it('should return null when thread does not exist', async () => {
      const threadId = uuidv7()
      const result = await getTriggerPromptForThread(getDb(), threadId)
      expect(result).toBe(null)
    })

    it('should return null when thread was not triggered by automation', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
        wasTriggeredByAutomation: 0,
      })

      const result = await getTriggerPromptForThread(getDb(), threadId)
      expect(result).not.toBe(null)
      expect(result?.wasTriggeredByAutomation).toBe(false)
      expect(result?.isAutomationDeleted).toBe(false)
      expect(result?.prompt).toBe(null)
    })

    it('should return automation info when thread was triggered by automation', async () => {
      const threadId = uuidv7()
      const promptId = uuidv7()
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

      await db.insert(promptsTable).values({
        id: promptId,
        prompt: 'Test automation prompt',
        modelId: modelId,
      })

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
        wasTriggeredByAutomation: 1,
        triggeredBy: promptId,
      })

      const result = await getTriggerPromptForThread(getDb(), threadId)
      expect(result).not.toBe(null)
      expect(result?.wasTriggeredByAutomation).toBe(true)
      expect(result?.isAutomationDeleted).toBe(false)
      expect(result?.prompt?.id).toBe(promptId)
    })

    it('should return automation info with deleted flag when triggeredBy is null', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
        wasTriggeredByAutomation: 1,
        triggeredBy: null, // No prompt exists
      })

      const result = await getTriggerPromptForThread(getDb(), threadId)
      expect(result).not.toBe(null)
      expect(result?.wasTriggeredByAutomation).toBe(true)
      expect(result?.isAutomationDeleted).toBe(true)
      expect(result?.prompt).toBe(null)
    })

    it('should return automation info with deleted flag when prompt is soft-deleted', async () => {
      const threadId = uuidv7()
      const promptId = uuidv7()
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

      // Create prompt and soft-delete it
      await db.insert(promptsTable).values({
        id: promptId,
        prompt: 'Test automation prompt',
        modelId: modelId,
        deletedAt: nowIso(),
      })

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
        wasTriggeredByAutomation: 1,
        triggeredBy: promptId, // References the soft-deleted prompt
      })

      const result = await getTriggerPromptForThread(getDb(), threadId)
      expect(result).not.toBe(null)
      expect(result?.wasTriggeredByAutomation).toBe(true)
      expect(result?.isAutomationDeleted).toBe(true)
      expect(result?.prompt).toBe(null)
    })
  })

  describe('resetAutomationToDefault', () => {
    beforeEach(async () => {
      const db = getDb()
      await db.delete(modelsTable)
      await db.delete(promptsTable)
      await reconcileDefaultsForTable(db, modelsTable, defaultModels, hashModel)
      await reconcileDefaultsForTable(db, promptsTable, defaultAutomations, hashPrompt)
    })

    it('resets modified automation to default state', async () => {
      const db = getDb()
      const defaultAutomation = defaultAutomations[0]

      // User modifies the automation
      await db
        .update(promptsTable)
        .set({ title: 'Modified Title', prompt: 'Modified content' })
        .where(eq(promptsTable.id, defaultAutomation.id))

      // Verify it's modified
      let automation = (await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.id, defaultAutomation.id))
        .get()) as Prompt
      expect(automation?.title).toBe('Modified Title')
      expect(automation?.prompt).toBe('Modified content')

      // Reset to default
      await resetAutomationToDefault(getDb(), defaultAutomation.id, defaultAutomation)

      // Verify it's reset
      automation = (await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.id, defaultAutomation.id))
        .get()) as Prompt
      expect(automation?.title).toBe(defaultAutomation.title)
      expect(automation?.prompt).toBe(defaultAutomation.prompt)
      // Hash should be computed from the default
      expect(automation?.defaultHash).toBe(hashPrompt(defaultAutomation))

      // Verify hash now matches
      if (automation) {
        const currentHash = hashPrompt(automation)
        expect(automation.defaultHash).toBeDefined()
        expect(currentHash).toBe(automation.defaultHash!)
      }
    })

    it('after reset, modification detection works correctly', async () => {
      const db = getDb()
      const defaultAutomation = defaultAutomations[0]

      // Modify
      await db.update(promptsTable).set({ title: 'Modified' }).where(eq(promptsTable.id, defaultAutomation.id))

      // Verify detected as modified
      let automation = (await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.id, defaultAutomation.id))
        .get()) as Prompt
      expect(automation).toBeDefined()
      if (automation) {
        const currentHash = hashPrompt(automation)
        expect(currentHash).not.toBe(automation.defaultHash)
      }

      // Reset
      await resetAutomationToDefault(getDb(), defaultAutomation.id, defaultAutomation)

      // Verify no longer detected as modified
      automation = (await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.id, defaultAutomation.id))
        .get()) as Prompt
      expect(automation).toBeDefined()
      if (automation) {
        const currentHash = hashPrompt(automation)
        expect(automation.defaultHash).toBeDefined()
        expect(currentHash).toBe(automation.defaultHash!)
      }
    })

    it('refreshes a stale defaultHash (e.g. from a previous hashPrompt formula)', async () => {
      const db = getDb()
      const defaultAutomation = defaultAutomations[0]

      // Simulate a row whose defaultHash was stamped under an older hashPrompt
      // formula — reset must overwrite it, not preserve it.
      await db
        .update(promptsTable)
        .set({ defaultHash: 'stale-from-an-older-era' })
        .where(eq(promptsTable.id, defaultAutomation.id))

      await resetAutomationToDefault(getDb(), defaultAutomation.id, defaultAutomation)

      const automation = (await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.id, defaultAutomation.id))
        .get()) as Prompt
      expect(automation?.defaultHash).toBe(hashPrompt(defaultAutomation))
      expect(hashPrompt(automation)).toBe(automation.defaultHash!)
    })

    it('preserves the row userId (does not overwrite with null from the default template)', async () => {
      const db = getDb()
      const defaultAutomation = defaultAutomations[0]

      // The default template carries `userId: null`. Reset must leave the
      // row's real user_id intact — otherwise PowerSync queues a
      // `{ user_id: null }` PATCH that the upload handler rejects.
      await db.update(promptsTable).set({ userId: 'real-user-id' }).where(eq(promptsTable.id, defaultAutomation.id))

      await resetAutomationToDefault(getDb(), defaultAutomation.id, defaultAutomation)

      const automation = (await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.id, defaultAutomation.id))
        .get()) as Prompt
      expect(automation?.userId).toBe('real-user-id')
    })
  })

  describe('createAutomation', () => {
    it('should create a new automation', async () => {
      const db = getDb()
      const modelId = uuidv7()
      const promptId = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await createAutomation(getDb(), {
        id: promptId,
        title: 'Test Automation',
        prompt: 'Test prompt content',
        modelId: modelId,
      })

      const prompts = await getAllPrompts(getDb())
      expect(prompts.map((p) => p.id)).toContain(promptId)
    })

    it('should create multiple automations', async () => {
      const db = getDb()
      const modelId = uuidv7()
      const promptId1 = uuidv7()
      const promptId2 = uuidv7()

      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await createAutomation(getDb(), { id: promptId1, prompt: 'Prompt 1', modelId: modelId })
      await createAutomation(getDb(), { id: promptId2, prompt: 'Prompt 2', modelId: modelId })

      const prompts = await getAllPrompts(getDb())
      expect(prompts).toHaveLength(2)
    })
  })
})

describe('getAutomationsPage', () => {
  beforeEach(async () => {
    await resetTestDatabase()
  })

  const promptRow = (n: number, extra: Partial<typeof promptsTable.$inferInsert> = {}) => ({
    id: `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`,
    title: `Automation ${n}`,
    prompt: 'do it',
    modelId: 'model-1',
    ...extra,
  })

  it('pages by id: first page, next page from the cursor, then the last page', async () => {
    const db = getDb()
    await db.insert(promptsTable).values([3, 1, 5, 2, 4].map((n) => promptRow(n)))
    const first = await getAutomationsPage(db, { limit: 2 })
    expect(first.map((row) => row.id)).toEqual([promptRow(1).id, promptRow(2).id])
    const second = await getAutomationsPage(db, { limit: 2, afterId: promptRow(2).id })
    expect(second.map((row) => row.id)).toEqual([promptRow(3).id, promptRow(4).id])
    const last = await getAutomationsPage(db, { limit: 2, afterId: promptRow(4).id })
    expect(last.map((row) => row.id)).toEqual([promptRow(5).id])
  })

  it('leaves the prompt body out and groups live triggers on the page only', async () => {
    const db = getDb()
    await db.insert(promptsTable).values([promptRow(1), promptRow(2), promptRow(3)])
    await db.insert(triggersTable).values([
      { id: 't1', triggerType: 'time', triggerTime: '08:00', promptId: promptRow(1).id, isEnabled: 1 },
      { id: 't2', triggerType: 'time', triggerTime: '09:00', promptId: promptRow(1).id, isEnabled: 0 },
      {
        id: 't3',
        triggerType: 'time',
        triggerTime: '10:00',
        promptId: promptRow(2).id,
        isEnabled: 1,
        deletedAt: nowIso(),
      },
      { id: 't4', triggerType: 'time', triggerTime: '11:00', promptId: promptRow(3).id, isEnabled: 1 },
    ])
    const result = await getAutomationsPage(db, { limit: 2 })
    expect(result.map((row) => [row.id, row.triggers.map((trigger) => trigger.triggerTime)])).toEqual([
      [promptRow(1).id, ['08:00', '09:00']],
      [promptRow(2).id, []],
    ])
    expect(Object.keys(result[0]).sort()).toEqual(['id', 'modelId', 'title', 'triggers'])
  })

  it('excludes soft-deleted prompts', async () => {
    const db = getDb()
    await db.insert(promptsTable).values([promptRow(1), promptRow(2, { deletedAt: nowIso() })])
    expect((await getAutomationsPage(db, { limit: 10 })).map((row) => row.id)).toEqual([promptRow(1).id])
  })
})
