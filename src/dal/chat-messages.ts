/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { isInsertConflictError } from '../lib/sqlite-errors'
import { chatMessagesTable } from '../db/tables'
import type { ChatMessage, DrizzleQueryWithPromise, ThunderboltUIMessage, UIMessageMetadata } from '../types'
import { convertUIMessageToDbChatMessage } from '../lib/utils'
import { getChatThread, updateChatThread } from './chat-threads'

/**
 * Gets a single chat message by ID (excluding soft-deleted)
 */
export const getMessage = async (db: AnyDrizzleDatabase, messageId: string): Promise<ChatMessage | undefined> => {
  return (await db
    .select()
    .from(chatMessagesTable)
    .where(and(eq(chatMessagesTable.id, messageId), isNull(chatMessagesTable.deletedAt)))
    .get()) as ChatMessage | undefined
}

/**
 * True for ask-widget answer turns, which go to the model as a user message the transcript hides.
 * Mirrors the search index's `hiddenWhen` for messages, including its `json_valid` guard.
 */
export const askAnswersHiddenSql = sql`(CASE WHEN json_valid(${chatMessagesTable.metadata}) THEN json_extract(${chatMessagesTable.metadata}, '$.askAnswers') END) IS 1`

const visibleMessageColumns = {
  id: chatMessagesTable.id,
  chatId: chatMessagesTable.chatThreadId,
  role: chatMessagesTable.role,
  content: chatMessagesTable.content,
}

/** One page of a chat's visible messages, oldest first, resuming after `afterId`. */
export const getChatMessagesPage = async (
  db: AnyDrizzleDatabase,
  chatId: string,
  { limit, afterId }: { limit: number; afterId?: string },
) =>
  db
    .select(visibleMessageColumns)
    .from(chatMessagesTable)
    .where(
      and(
        eq(chatMessagesTable.chatThreadId, chatId),
        isNull(chatMessagesTable.deletedAt),
        sql`NOT ${askAnswersHiddenSql}`,
        afterId === undefined ? undefined : gt(chatMessagesTable.id, afterId),
      ),
    )
    .orderBy(asc(chatMessagesTable.id))
    .limit(limit)

/** A single visible message, or undefined when it is missing, soft-deleted or an ask answer. */
export const getVisibleChatMessage = async (db: AnyDrizzleDatabase, id: string) =>
  db
    .select(visibleMessageColumns)
    .from(chatMessagesTable)
    .where(and(eq(chatMessagesTable.id, id), isNull(chatMessagesTable.deletedAt), sql`NOT ${askAnswersHiddenSql}`))
    .get()

/** Read widget state without transferring the body or decoding message parts and metadata in JavaScript. */
export const getMessageCache = async (
  db: AnyDrizzleDatabase,
  messageId: string,
): Promise<Pick<ChatMessage, 'cache'> | undefined> =>
  db
    .select({ cache: chatMessagesTable.cache })
    .from(chatMessagesTable)
    .where(and(eq(chatMessagesTable.id, messageId), isNull(chatMessagesTable.deletedAt)))
    .get()

/**
 * Gets all chat messages for a specific thread (excluding soft-deleted).
 * Returns the query so callers can await it or watch it with `toCompilableQuery`.
 */
export const getChatMessages = (db: AnyDrizzleDatabase, threadId: string) => {
  const query = db
    .select()
    .from(chatMessagesTable)
    .where(and(eq(chatMessagesTable.chatThreadId, threadId), isNull(chatMessagesTable.deletedAt)))
    .orderBy(chatMessagesTable.id)
  return query as typeof query & DrizzleQueryWithPromise<ChatMessage>
}

/**
 * Gets the last live message's identity for parent chaining and model selection.
 */
export const getLastMessage = async (
  db: AnyDrizzleDatabase,
  threadId: string,
): Promise<Pick<ChatMessage, 'id' | 'modelId'> | null> => {
  const lastMessage = await db
    .select({ id: chatMessagesTable.id, modelId: chatMessagesTable.modelId })
    .from(chatMessagesTable)
    .where(and(eq(chatMessagesTable.chatThreadId, threadId), isNull(chatMessagesTable.deletedAt)))
    .orderBy(desc(chatMessagesTable.id))
    .limit(1)
    .get()

  return lastMessage ?? null
}

/**
 * Applies a chat message's mutable columns to an existing row on the insert-first
 * conflict path (shared by the batch save and the streaming fast path).
 *
 * Deliberately omits `parentId`: a message's position in the tree is fixed at
 * insert time. Re-saving the same id (streaming partials, then the `onFinish`
 * complete save) must never restructure the tree. Recomputing the parent from
 * `getLastMessage` would return the row being written and make the message its
 * own parent, corrupting the tree.
 */
const updateMutableMessageColumns = async (db: AnyDrizzleDatabase, msg: ChatMessage): Promise<void> => {
  await db
    .update(chatMessagesTable)
    .set({
      content: msg.content,
      parts: msg.parts,
      role: msg.role,
      metadata: msg.metadata,
    })
    .where(eq(chatMessagesTable.id, msg.id))
}

/**
 * Saves messages to a chat thread and updates context size if available
 * @param threadId - The ID of the chat thread
 * @param messages - Array of UI messages to save
 * @param options - Set updateContext to false when editing historical messages
 * @returns The saved database messages
 * @throws Error if thread is not found
 */
export const saveMessagesWithContextUpdate = async (
  db: AnyDrizzleDatabase,
  threadId: string,
  messages: ThunderboltUIMessage[],
  { updateContext = true }: { updateContext?: boolean } = {},
): Promise<ChatMessage[]> => {
  // Verify thread exists
  const thread = await getChatThread(db, threadId)
  if (!thread) {
    throw new Error('Thread not found')
  }

  // Get the last message in the thread to use as parent for new messages
  const lastMessage = await getLastMessage(db, threadId)
  const parentId = lastMessage?.id ?? null

  // Convert UI messages to DB messages with parent relationship
  const dbChatMessages = messages.map((message, index) => {
    // For the first message in this batch, use the last message in the thread as parent
    // For subsequent messages in the batch, use the previous message in the batch
    const messageParentId = index === 0 ? parentId : messages[index - 1].id
    return convertUIMessageToDbChatMessage(message, threadId, messageParentId)
  })

  await db.transaction(async (tx) => {
    // Insert-first pattern for PowerSync compatibility.
    // PowerSync uses views which don't support ON CONFLICT, so we can't use upsert.
    // Try insert first, then update on unique constraint violation to avoid race conditions
    // when multiple components save messages simultaneously.
    for (const msg of dbChatMessages) {
      try {
        await tx.insert(chatMessagesTable).values(msg)
      } catch (err) {
        if (!isInsertConflictError(err)) {
          throw err
        }
        // Conflict-update omits `parentId` to preserve tree position — see
        // updateMutableMessageColumns for the self-parent guard rationale.
        await updateMutableMessageColumns(tx, msg)
      }
    }

    // Update context size if available in latest message
    const latestMessage = messages[messages.length - 1]
    const metadata = latestMessage?.metadata as UIMessageMetadata | undefined

    const contextSize = metadata?.contextTokens ?? metadata?.usage?.totalTokens
    if (updateContext && contextSize !== undefined) {
      await updateChatThread(tx, threadId, { contextSize })
    }
  })

  return dbChatMessages
}

/**
 * Fast path for persisting an in-flight assistant message while it streams.
 *
 * Unlike {@link saveMessagesWithContextUpdate}, this skips the per-save thread
 * existence lookup and the `getLastMessage` parent lookup — during a single
 * streaming turn the thread already exists (created when the user message was
 * saved) and the parent never changes, so those two SELECTs are pure overhead
 * repeated every throttle interval. The caller supplies `parentId` (read once
 * from the in-memory message list), and the conflict-update rewrites only the
 * mutable `content`/`parts`/`metadata` — never `parentId` — so repeat saves of
 * the same row cannot make the message its own parent.
 *
 * Context-size bookkeeping is intentionally left to the authoritative `onFinish`
 * save; partial saves exist solely for crash recovery.
 *
 * The conflict-update rewrites only the mutable columns — never `parentId` — so
 * repeat saves of the same row cannot make the message its own parent.
 */
export const saveStreamingAssistantMessage = async (
  db: AnyDrizzleDatabase,
  threadId: string,
  message: ThunderboltUIMessage,
  parentId: string | null,
): Promise<void> => {
  const dbMessage = convertUIMessageToDbChatMessage(message, threadId, parentId)

  // Insert-first (PowerSync views don't support ON CONFLICT). The first partial
  // save inserts the row; every later save falls through to the update.
  try {
    await db.insert(chatMessagesTable).values(dbMessage)
  } catch (err) {
    if (!isInsertConflictError(err)) {
      throw err
    }
    await updateMutableMessageColumns(db, dbMessage)
  }
}

/**
 * Updates a specific cache field for a message
 * Uses flat key-value storage with camelCase namespace (e.g., "linkPreview/https://example.com")
 */
export const updateMessageCache = async (
  db: AnyDrizzleDatabase,
  messageId: string,
  cacheKey: string,
  value: unknown,
): Promise<void> => {
  const message = await getMessageCache(db, messageId)

  if (!message) {
    throw new Error('Message not found')
  }

  // Simple flat key-value storage
  const updatedCache = { ...(message.cache || {}), [cacheKey]: value } as typeof message.cache
  await db.update(chatMessagesTable).set({ cache: updatedCache }).where(eq(chatMessagesTable.id, messageId))
}

export const updateMessage = async (
  db: AnyDrizzleDatabase,
  messageId: string,
  message: Partial<ChatMessage>,
): Promise<void> => {
  await db.update(chatMessagesTable).set(message).where(eq(chatMessagesTable.id, messageId))
}
