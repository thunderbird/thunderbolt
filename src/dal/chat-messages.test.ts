/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable, modelsTable } from '@/db/tables'
import type { ThunderboltUIMessage } from '@/types'
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { SQLiteRemoteSession } from 'drizzle-orm/sqlite-proxy'
import { v7 as uuidv7 } from 'uuid'
import {
  askAnswersHiddenSql,
  getChatMessages,
  getChatMessagesPage,
  getVisibleChatMessage,
  getLastMessage,
  getMessage,
  getMessageCache,
  saveMessagesWithContextUpdate,
  saveStreamingAssistantMessage,
  updateMessageCache,
} from './chat-messages'
import { searchEntities } from '@/search/registry'
import { isAskAnswersMessage } from '@/widgets/ask/lib'
import { deleteChatThread } from './chat-threads'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('Chat Messages DAL', () => {
  beforeEach(async () => {
    // Reset database before each test to prevent pollution from randomized test order
    await resetTestDatabase()
  })

  describe('message projections', () => {
    it('reads cache and last-message identity without materializing a large message body', async () => {
      const db = getDb()
      const id = uuidv7()
      const threadId = uuidv7()
      const modelId = uuidv7()
      const content = 'Message text and tool output. '.repeat(2048)
      const cache = { connectIntegrationWidget: { isHidden: true } }
      await db.insert(chatMessagesTable).values({
        id,
        chatThreadId: threadId,
        modelId,
        role: 'assistant',
        content,
        parts: [{ type: 'text', text: content }],
        cache,
      })
      const completeMessage = await getMessage(db, id)
      const prepareQuery = spyOn(SQLiteRemoteSession.prototype, 'prepareQuery')
      try {
        const cachedMessage = await getMessageCache(db, id)
        const lastMessage = await getLastMessage(db, threadId)

        expect(cachedMessage).toEqual({ cache })
        expect(lastMessage).toEqual({ id, modelId })
        expect(prepareQuery).toHaveBeenCalledTimes(2)
        for (const [query] of prepareQuery.mock.calls) {
          expect(query.sql).not.toContain('"content"')
          expect(query.sql).not.toContain('"parts"')
          expect(query.sql).not.toContain('"metadata"')
        }
        const completeBytes = JSON.stringify(completeMessage).length
        expect(JSON.stringify(cachedMessage).length).toBeLessThan(completeBytes / 100)
        expect(JSON.stringify(lastMessage).length).toBeLessThan(completeBytes / 100)
      } finally {
        prepareQuery.mockRestore()
      }
    })

    it('distinguishes an empty cache from missing and soft-deleted messages', async () => {
      const db = getDb()
      await db.insert(chatMessagesTable).values([
        { id: 'empty-cache', chatThreadId: 'thread' },
        { id: 'deleted-cache', chatThreadId: 'thread', deletedAt: '2026-01-01T00:00:00.000Z' },
      ])

      expect(await getMessageCache(db, 'empty-cache')).toEqual({ cache: null })
      expect(await getMessageCache(db, 'missing-cache')).toBeUndefined()
      expect(await getMessageCache(db, 'deleted-cache')).toBeUndefined()
    })

    it('keeps the last live message in its own thread when newer messages are deleted or elsewhere', async () => {
      const db = getDb()
      await db.insert(chatMessagesTable).values([
        { id: '01', chatThreadId: 'thread' },
        { id: '02', chatThreadId: 'thread', deletedAt: '2026-01-01T00:00:00.000Z' },
        { id: '03', chatThreadId: 'other-thread', modelId: 'other-model' },
      ])

      expect(await getLastMessage(db, 'thread')).toEqual({ id: '01', modelId: null })
      expect(await getLastMessage(db, 'missing-thread')).toBeNull()
    })

    it('merges cache entries without touching the message body and rejects missing or deleted rows', async () => {
      const db = getDb()
      await db.insert(chatMessagesTable).values([
        { id: 'live-cache', content: 'Keep this message', cache: { existing: { isHidden: true } } },
        { id: 'deleted-cache', deletedAt: '2026-01-01T00:00:00.000Z', cache: { existing: { isHidden: true } } },
      ])
      const before = await getMessage(db, 'live-cache')
      if (!before) {
        throw new Error('Fixture message missing')
      }

      await updateMessageCache(db, 'live-cache', 'added', { isHidden: false })

      expect(await getMessage(db, 'live-cache')).toEqual({
        ...before,
        cache: { existing: { isHidden: true }, added: { isHidden: false } },
      })
      await expect(updateMessageCache(db, 'missing-cache', 'added', { isHidden: false })).rejects.toThrow(
        'Message not found',
      )
      await expect(updateMessageCache(db, 'deleted-cache', 'added', { isHidden: false })).rejects.toThrow(
        'Message not found',
      )
      expect(
        (await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, 'deleted-cache')).get())?.cache,
      ).toEqual({ existing: { isHidden: true } })
    })
  })

  describe('getChatMessages', () => {
    it('should return empty array when thread has no messages', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const messages = await getChatMessages(getDb(), threadId)
      expect(messages).toEqual([])
    })

    it('should return messages for a thread', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const messageId1 = uuidv7()
      const messageId2 = uuidv7()

      await db.insert(chatMessagesTable).values([
        {
          id: messageId1,
          chatThreadId: threadId,
          role: 'user',
          content: 'Hello',
        },
        {
          id: messageId2,
          chatThreadId: threadId,
          role: 'assistant',
          content: 'Hi there!',
        },
      ])

      const messages = await getChatMessages(getDb(), threadId)
      expect(messages).toHaveLength(2)
      expect(messages.map((m) => m.id)).toContain(messageId1)
      expect(messages.map((m) => m.id)).toContain(messageId2)
    })

    it('should return messages ordered by id', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const messageId1 = uuidv7()
      const messageId2 = uuidv7()

      // Insert messages in reverse order
      await db.insert(chatMessagesTable).values([
        {
          id: messageId2,
          chatThreadId: threadId,
          role: 'assistant',
          content: 'Second message',
        },
        {
          id: messageId1,
          chatThreadId: threadId,
          role: 'user',
          content: 'First message',
        },
      ])

      const messages = await getChatMessages(getDb(), threadId)
      expect(messages).toHaveLength(2)
      expect(messages[0]?.id).toBe(messageId1)
      expect(messages[1]?.id).toBe(messageId2)
    })
  })

  describe('getLastMessage', () => {
    it('should return null when thread has no messages', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const lastMessage = await getLastMessage(getDb(), threadId)
      expect(lastMessage).toBeNull()
    })

    it('should return the last message for a thread', async () => {
      const threadId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const messageId1 = uuidv7()
      const messageId2 = uuidv7()
      const modelId = uuidv7()

      // Create model first
      await db.insert(modelsTable).values({
        id: modelId,
        provider: 'openai',
        name: 'Test Model',
        model: 'gpt-4',
        isSystem: 0,
        enabled: 1,
      })

      await db.insert(chatMessagesTable).values([
        {
          id: messageId1,
          chatThreadId: threadId,
          role: 'user',
          content: 'First message',
        },
        {
          id: messageId2,
          chatThreadId: threadId,
          role: 'assistant',
          content: 'Last message',
          modelId: modelId,
        },
      ])

      const lastMessage = await getLastMessage(getDb(), threadId)
      expect(lastMessage).not.toBeUndefined()
      expect(lastMessage?.id).toBe(messageId2)
      expect(lastMessage?.modelId).toBe(modelId)
    })
  })

  describe('saveMessagesWithContextUpdate with parent_id', () => {
    it('should set parent_id to null for first message in empty thread', async () => {
      const threadId = uuidv7()
      const messageId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const messages: ThunderboltUIMessage[] = [
        {
          id: messageId,
          role: 'user',
          parts: [{ type: 'text', text: 'First message' }],
        },
      ]

      await saveMessagesWithContextUpdate(getDb(), threadId, messages)

      const savedMessages = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, messageId))
      expect(savedMessages).toHaveLength(1)
      expect(savedMessages[0]?.parentId).toBe(null)
    })

    it('should set parent_id to last message when adding new message', async () => {
      const threadId = uuidv7()
      const messageId1 = uuidv7()
      const messageId2 = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      await db.insert(chatMessagesTable).values({
        id: messageId1,
        chatThreadId: threadId,
        role: 'user',
        content: 'First message',
        parentId: null,
      })

      const messages: ThunderboltUIMessage[] = [
        {
          id: messageId2,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Second message' }],
        },
      ]

      await saveMessagesWithContextUpdate(getDb(), threadId, messages)

      const savedMessages = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, messageId2))
      expect(savedMessages).toHaveLength(1)
      expect(savedMessages[0]?.parentId).toBe(messageId1)
    })

    it('should chain multiple messages in batch correctly', async () => {
      const threadId = uuidv7()
      const existingMessageId = uuidv7()
      const messageId1 = uuidv7()
      const messageId2 = uuidv7()
      const messageId3 = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      // Insert existing message
      await db.insert(chatMessagesTable).values({
        id: existingMessageId,
        chatThreadId: threadId,
        role: 'user',
        content: 'Existing message',
        parentId: null,
      })

      const messages: ThunderboltUIMessage[] = [
        {
          id: messageId1,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Message 1' }],
        },
        {
          id: messageId2,
          role: 'user',
          parts: [{ type: 'text', text: 'Message 2' }],
        },
        {
          id: messageId3,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Message 3' }],
        },
      ]

      await saveMessagesWithContextUpdate(getDb(), threadId, messages)

      const allMessages = await db
        .select()
        .from(chatMessagesTable)
        .where(eq(chatMessagesTable.chatThreadId, threadId))
        .orderBy(chatMessagesTable.id)

      expect(allMessages).toHaveLength(4)

      // First new message should point to existing message
      const msg1 = allMessages.find((m) => m.id === messageId1)
      expect(msg1?.parentId).toBe(existingMessageId)

      // Second new message should point to first new message
      const msg2 = allMessages.find((m) => m.id === messageId2)
      expect(msg2?.parentId).toBe(messageId1)

      // Third new message should point to second new message
      const msg3 = allMessages.find((m) => m.id === messageId3)
      expect(msg3?.parentId).toBe(messageId2)
    })

    it('should fall back to update when message id already exists (insert-first pattern for PowerSync)', async () => {
      const threadId = uuidv7()
      const messageId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      // Insert message directly to simulate race: another caller already saved it
      await db.insert(chatMessagesTable).values({
        id: messageId,
        chatThreadId: threadId,
        role: 'user',
        content: 'Original content',
        parentId: null,
      })

      // saveMessagesWithContextUpdate tries insert first, gets PRIMARY KEY constraint, falls back to update
      const messages: ThunderboltUIMessage[] = [
        {
          id: messageId,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Updated content' }],
        },
      ]

      await saveMessagesWithContextUpdate(getDb(), threadId, messages)

      const saved = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, messageId)).get()
      expect(saved?.content).toBe('Updated content')
      expect(saved?.role).toBe('assistant')
    })

    it('should not overwrite parent_id when re-saving an existing message (self-parent guard)', async () => {
      // Reproduces the streaming re-save: the assistant row already exists and is
      // now the newest message in the thread, so `getLastMessage` would return
      // the row itself. The conflict-update must NOT re-point parent_id to that
      // (making the message its own parent).
      const threadId = uuidv7()
      const userMessageId = uuidv7()
      const assistantMessageId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({ id: threadId, title: 'Test Thread', isEncrypted: 0 })
      await db.insert(chatMessagesTable).values([
        { id: userMessageId, chatThreadId: threadId, role: 'user', content: 'Question', parentId: null },
        {
          id: assistantMessageId,
          chatThreadId: threadId,
          role: 'assistant',
          content: 'Partial',
          parentId: userMessageId,
        },
      ])

      const messages: ThunderboltUIMessage[] = [
        {
          id: assistantMessageId,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Complete answer' }],
        },
      ]

      await saveMessagesWithContextUpdate(getDb(), threadId, messages)

      const saved = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, assistantMessageId)).get()
      expect(saved?.content).toBe('Complete answer')
      // parent_id stays pointed at the user message, never at itself.
      expect(saved?.parentId).toBe(userMessageId)
    })

    it('should update context size from message metadata', async () => {
      const threadId = uuidv7()
      const messageId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({
        id: threadId,
        title: 'Test Thread',
        isEncrypted: 0,
      })

      const messages: ThunderboltUIMessage[] = [
        {
          id: messageId,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Response' }],
          metadata: {
            usage: {
              inputTokens: 100,
              outputTokens: 200,
              totalTokens: 300,
            },
          },
        },
      ]

      await saveMessagesWithContextUpdate(getDb(), threadId, messages)

      const thread = await db.select().from(chatThreadsTable).where(eq(chatThreadsTable.id, threadId)).get()
      expect(thread?.contextSize).toBe(300)
    })

    it('persists a compaction checkpoint and context size without changing billing usage or transcript content', async () => {
      const db = getDb()
      const threadId = uuidv7()
      await db.insert(chatThreadsTable).values({ id: threadId, title: 'Compacted', isEncrypted: 0 })
      const checkpoint = {
        version: 1 as const,
        summary: 'Decisions',
        tokensBefore: 9_000,
        contextTokens: 123,
        retainedTail: [],
      }
      const message: ThunderboltUIMessage = {
        id: uuidv7(),
        role: 'assistant',
        parts: [{ type: 'text', text: 'Visible answer' }],
        metadata: {
          contextCompaction: checkpoint,
          contextTokens: 123,
          usage: { inputTokens: 8900, outputTokens: 100, totalTokens: 9000 },
        },
      }
      await saveMessagesWithContextUpdate(db, threadId, [message])
      const saved = await getChatMessages(db, threadId)
      expect(saved[0].content).toBe('Visible answer')
      expect(saved[0].metadata).toEqual(message.metadata!)
      expect(
        (await db.select().from(chatThreadsTable).where(eq(chatThreadsTable.id, threadId)).get())?.contextSize,
      ).toBe(123)
    })

    it.each([undefined, 500])(
      'preserves current context when patching a historical compaction with contextTokens %p',
      async (contextTokens) => {
        const db = getDb()
        const threadId = uuidv7()
        await db.insert(chatThreadsTable).values({ id: threadId, title: 'Compacted', isEncrypted: 0 })
        const compaction = {
          agentId: 'agent',
          sessionId: 'session',
          compactionId: 'compact-1',
          status: 'in_progress',
        }
        const older: ThunderboltUIMessage = {
          id: uuidv7(),
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Earlier reply' },
            { type: 'data-acp-compaction', data: compaction },
          ],
          metadata: {
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            usage: { inputTokens: 800, outputTokens: 50, totalTokens: 850 },
          },
        }
        const latest: ThunderboltUIMessage = {
          id: uuidv7(),
          role: 'assistant',
          parts: [{ type: 'text', text: 'Current reply' }],
          metadata: { contextTokens: 2000 },
        }
        await saveMessagesWithContextUpdate(db, threadId, [older, latest])

        const updated: ThunderboltUIMessage = {
          ...older,
          parts: [
            older.parts[0],
            {
              type: 'data-acp-compaction',
              data: { ...compaction, status: 'completed', summary: [{ type: 'text', text: 'Earlier decisions' }] },
            },
          ],
        }
        await saveMessagesWithContextUpdate(db, threadId, [updated], { updateContext: false })

        const saved = await getChatMessages(db, threadId)
        expect(saved).toHaveLength(2)
        expect(saved[0].parts).toEqual(updated.parts)
        expect(saved[0].metadata).toEqual(older.metadata!)
        expect(saved[0].parentId).toBeNull()
        expect(saved[1].parts).toEqual(latest.parts)
        expect(saved[1].parentId).toBe(older.id)
        expect(
          (await db.select().from(chatThreadsTable).where(eq(chatThreadsTable.id, threadId)).get())?.contextSize,
        ).toBe(2000)
      },
    )
  })

  describe('saveStreamingAssistantMessage', () => {
    it('should insert a new assistant message with the supplied parent_id', async () => {
      const threadId = uuidv7()
      const userMessageId = uuidv7()
      const assistantMessageId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({ id: threadId, title: 'Test Thread', isEncrypted: 0 })
      await db.insert(chatMessagesTable).values({
        id: userMessageId,
        chatThreadId: threadId,
        role: 'user',
        content: 'Question',
        parentId: null,
      })

      await saveStreamingAssistantMessage(
        getDb(),
        threadId,
        { id: assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'Partial' }] },
        userMessageId,
      )

      const saved = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, assistantMessageId)).get()
      expect(saved?.role).toBe('assistant')
      expect(saved?.content).toBe('Partial')
      expect(saved?.parentId).toBe(userMessageId)
    })

    it('should update content/parts on repeat saves without changing parent_id', async () => {
      const threadId = uuidv7()
      const userMessageId = uuidv7()
      const assistantMessageId = uuidv7()
      const db = getDb()

      await db.insert(chatThreadsTable).values({ id: threadId, title: 'Test Thread', isEncrypted: 0 })
      await db.insert(chatMessagesTable).values({
        id: userMessageId,
        chatThreadId: threadId,
        role: 'user',
        content: 'Question',
        parentId: null,
      })

      // First partial → insert with the correct parent.
      await saveStreamingAssistantMessage(
        getDb(),
        threadId,
        { id: assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'Hel' }] },
        userMessageId,
      )

      // Subsequent partials pass parentId=null (caller only recomputes the parent
      // once); the upsert must keep the original parent, never null it out.
      await saveStreamingAssistantMessage(
        getDb(),
        threadId,
        { id: assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'Hello world' }] },
        null,
      )

      const saved = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, assistantMessageId)).get()
      expect(saved?.content).toBe('Hello world')
      expect(saved?.parentId).toBe(userMessageId)

      // Exactly one row for the message id (no duplicate inserted).
      const all = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, assistantMessageId))
      expect(all).toHaveLength(1)
    })

    it('should not require a thread row to exist (skips the existence check)', async () => {
      // The generic path throws "Thread not found"; the fast path trusts the
      // streaming invariant and goes straight to the upsert.
      const threadId = uuidv7()
      const assistantMessageId = uuidv7()
      const db = getDb()

      await saveStreamingAssistantMessage(
        getDb(),
        threadId,
        { id: assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'Orphan-safe' }] },
        null,
      )

      const saved = await db.select().from(chatMessagesTable).where(eq(chatMessagesTable.id, assistantMessageId)).get()
      expect(saved?.content).toBe('Orphan-safe')
    })
  })
})

describe('visible chat message reads', () => {
  beforeEach(async () => {
    await resetTestDatabase()
  })

  const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`
  const threadId = id(100)

  const seed = async () => {
    const db = getDb()
    await db.insert(chatThreadsTable).values({ id: threadId })
    await db.insert(chatMessagesTable).values([
      { id: id(1), chatThreadId: threadId, role: 'user', content: 'one' },
      { id: id(2), chatThreadId: threadId, role: 'assistant', content: 'two' },
      { id: id(3), chatThreadId: threadId, role: 'user', content: 'answers', metadata: { askAnswers: true } },
      { id: id(4), chatThreadId: threadId, role: 'assistant', content: 'gone', deletedAt: '2026-01-01' },
      { id: id(5), chatThreadId: threadId, role: 'assistant', content: 'five' },
    ])
  }

  it('pages visible messages oldest first, skipping ask answers and deleted rows', async () => {
    await seed()
    const db = getDb()
    const first = await getChatMessagesPage(db, threadId, { limit: 2 })
    expect(first).toEqual([
      { id: id(1), chatId: threadId, role: 'user', content: 'one' },
      { id: id(2), chatId: threadId, role: 'assistant', content: 'two' },
    ])
    expect(await getChatMessagesPage(db, threadId, { limit: 2, afterId: id(2) })).toEqual([
      { id: id(5), chatId: threadId, role: 'assistant', content: 'five' },
    ])
  })

  it('never pages in a message from another chat', async () => {
    await seed()
    const db = getDb()
    const otherThreadId = id(200)
    await db.insert(chatThreadsTable).values({ id: otherThreadId })
    await db.insert(chatMessagesTable).values([
      { id: id(6), chatThreadId: otherThreadId, role: 'user', content: 'other six' },
      { id: id(7), chatThreadId: otherThreadId, role: 'assistant', content: 'other seven' },
    ])
    const all = await getChatMessagesPage(db, threadId, { limit: 50 })
    expect(all.map((row) => row.id)).toEqual([id(1), id(2), id(5)])
    expect((await getChatMessagesPage(db, otherThreadId, { limit: 50 })).map((row) => row.id)).toEqual([id(6), id(7)])
    expect(await getChatMessagesPage(db, threadId, { limit: 50, afterId: id(5) })).toEqual([])
  })

  it('getVisibleChatMessage hides ask answers and deleted rows', async () => {
    await seed()
    const db = getDb()
    expect(await getVisibleChatMessage(db, id(1))).toEqual({
      id: id(1),
      chatId: threadId,
      role: 'user',
      content: 'one',
    })
    expect(await getVisibleChatMessage(db, id(3))).toBeUndefined()
    expect(await getVisibleChatMessage(db, id(4))).toBeUndefined()
    expect(await getVisibleChatMessage(db, id(999))).toBeUndefined()
  })

  it('returns not-found for a message after its chat is deleted', async () => {
    await seed()
    const db = getDb()
    await deleteChatThread(db, threadId)
    expect(await getVisibleChatMessage(db, id(1))).toBeUndefined()
  })

  describe('askAnswersHiddenSql parity', () => {
    type Fixture = { name: string; role: 'user' | 'assistant'; metadata: string | null }
    const fixtures: Fixture[] = [
      { name: 'user ask answers', role: 'user', metadata: '{"askAnswers":true}' },
      { name: 'user askAnswers false', role: 'user', metadata: '{"askAnswers":false}' },
      { name: 'user other metadata', role: 'user', metadata: '{"other":1}' },
      { name: 'user null metadata', role: 'user', metadata: null },
      { name: 'user malformed metadata', role: 'user', metadata: 'not json' },
      { name: 'assistant ask answers', role: 'assistant', metadata: '{"askAnswers":true}' },
    ]

    const hiddenByName = async () => {
      const db = getDb()
      await db.insert(chatThreadsTable).values({ id: threadId })
      for (const [index, fixture] of fixtures.entries()) {
        await db.insert(chatMessagesTable).values({
          id: id(index + 1),
          chatThreadId: threadId,
          role: fixture.role,
          content: fixture.name,
        })
        // Raw write: the fixtures include metadata that is not valid JSON.
        await db.run(sql`UPDATE chat_messages SET metadata = ${fixture.metadata} WHERE id = ${id(index + 1)}`)
      }
      const rows = await db
        .select({ content: chatMessagesTable.content, hidden: askAnswersHiddenSql })
        .from(chatMessagesTable)
      return new Map(rows.map((row) => [row.content, Number(row.hidden) === 1]))
    }

    it('agrees with isAskAnswersMessage on user messages and never throws on malformed metadata', async () => {
      const hidden = await hiddenByName()
      for (const fixture of fixtures.filter((f) => f.role === 'user')) {
        const metadata = fixture.metadata?.startsWith('{') ? JSON.parse(fixture.metadata) : undefined
        expect(hidden.get(fixture.name)).toBe(isAskAnswersMessage({ role: 'user', metadata }))
      }
    })

    it('ignores the role, unlike isAskAnswersMessage, to match the search index', async () => {
      const hidden = await hiddenByName()
      expect(hidden.get('assistant ask answers')).toBe(true)
      expect(isAskAnswersMessage({ role: 'assistant', metadata: { askAnswers: true } })).toBe(false)
    })

    it('hides the same rows as the search index rule', async () => {
      const hidden = await hiddenByName()
      const rule = searchEntities.find((entity) => entity.hiddenWhen)?.hiddenWhen
      if (!rule) {
        throw new Error('The search registry has no hiddenWhen rule')
      }
      const db = getDb()
      const column = sql.raw(
        `(CASE WHEN json_valid(${rule.field}) THEN json_extract(${rule.field}, '${rule.path}') END) IS 1`,
      )
      const indexHidden = await db
        .select({ content: chatMessagesTable.content, hidden: column })
        .from(chatMessagesTable)
      for (const row of indexHidden) {
        expect(hidden.get(row.content as string)).toBe(Number(row.hidden) === 1)
      }
    })
  })
})
