/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../database'
import { chatMessagesTable, chatThreadsTable } from '../tables'
import { getChatActivityQuery } from './chat-activity-query'
import type { ChatThread, DrizzleQueryWithPromise } from './types'
import { clearNullableColumns, nowIso } from './utils'

/**
 * Where a chat came from.
 *
 * Both are set at creation and never by the chat itself. A chat belongs to at
 * most one of them in practice, but they aren't modelled as a union: a chat
 * started from a Mini App while a project is open legitimately has both, and
 * collapsing them would force the UI to pick a winner at write time.
 */
export type ChatThreadOrigin = {
  /** Owning project, when the chat was started from one. */
  projectId?: string | null
  /**
   * Mini App the chat was started from. Kept even after the app is
   * deregistered — see the column comment in `shared/sync/tables.ts`.
   */
  miniAppId?: string | null
}

/**
 * Checks if a chat thread ID exists as a soft-deleted record.
 * Used to detect when a user visits a URL for a deleted chat.
 */
export const isChatThreadDeleted = async (db: AnyDrizzleDatabase, id: string): Promise<boolean> => {
  const thread = await db
    .select({ id: chatThreadsTable.id })
    .from(chatThreadsTable)
    .where(and(eq(chatThreadsTable.id, id), isNotNull(chatThreadsTable.deletedAt)))
    .get()
  return thread !== undefined
}

/**
 * Gets live chats ordered by latest message activity, with creation as the floor.
 * `cwd` limits the list to chats started in that folder.
 */
export const getAllChatThreads = (db: AnyDrizzleDatabase, { cwd }: { cwd?: string } = {}) => {
  const query = getChatActivityQuery(db, cwd === undefined ? undefined : eq(chatThreadsTable.cwd, cwd))
  return query as typeof query & DrizzleQueryWithPromise<ChatThread>
}

/**
 * Gets a specific chat thread by ID (excluding soft-deleted)
 */
export const getChatThread = async (db: AnyDrizzleDatabase, id: string): Promise<ChatThread | null> => {
  const thread = await db
    .select()
    .from(chatThreadsTable)
    .where(and(eq(chatThreadsTable.id, id), isNull(chatThreadsTable.deletedAt)))
    .get()
  return (thread ?? null) as ChatThread | null
}

/**
 * Create a new chat thread
 * `agentId` is optional on creation so the first message can persist the
 * user's currently-selected agent atomically. Without this, new threads were
 * created with `agentId: null` and a reload would fall back to the built-in
 * default — losing the user's selection.
 */
export const createChatThread = async (
  db: AnyDrizzleDatabase,
  data: Pick<ChatThread, 'contextSize' | 'id' | 'title' | 'triggeredBy' | 'wasTriggeredByAutomation'> &
    Partial<Pick<ChatThread, 'cwd'>> &
    ChatThreadOrigin & { agentId?: string | null; isEncrypted?: 0 | 1 },
): Promise<void> => {
  await db.insert(chatThreadsTable).values({ ...data, isEncrypted: 0 })
}

/**
 * Update a chat thread
 *
 * `acpSessionId` is included so the chat layer (`src/chats/chat-instance.ts`)
 * can persist the ACP `sessionId` returned by `session/new` for non-built-in
 * agents — future loads call `session/load` when the agent advertises it.
 */
export const updateChatThread = async (
  db: AnyDrizzleDatabase,
  id: string,
  data: Partial<
    Pick<ChatThread, 'acpSessionId' | 'agentId' | 'contextSize' | 'title' | 'triggeredBy' | 'wasTriggeredByAutomation'>
  >,
): Promise<void> => {
  await db.update(chatThreadsTable).set(data).where(eq(chatThreadsTable.id, id))
}

/** Clears persisted ACP sessions for every thread routed to an agent. */
export const clearAcpSessionIdsForAgent = async (db: AnyDrizzleDatabase, agentId: string): Promise<void> => {
  await db
    .update(chatThreadsTable)
    .set({ acpSessionId: null })
    .where(
      and(
        eq(chatThreadsTable.agentId, agentId),
        isNotNull(chatThreadsTable.acpSessionId),
        isNull(chatThreadsTable.deletedAt),
      ),
    )
}

/**
 * Gets the context size for a chat thread (excluding soft-deleted)
 * @param threadId - The ID of the chat thread
 * @returns The context size in tokens, or null if not found/not known
 */
export const getContextSizeForThread = (db: AnyDrizzleDatabase, threadId: string) => {
  const query = db
    .select({ contextSize: chatThreadsTable.contextSize })
    .from(chatThreadsTable)
    .where(and(eq(chatThreadsTable.id, threadId), isNull(chatThreadsTable.deletedAt)))
  return query as typeof query & DrizzleQueryWithPromise<{ contextSize: number | null }>
}

/**
 * Soft deletes a specific chat thread by ID (sets deletedAt datetime)
 * Also soft-deletes all associated messages that haven't been deleted yet
 * Scrubs all nullable columns for privacy
 * UI code deletes chats through `src/chats/delete-chats.ts`, which also clears the device cache for them.
 * @returns The ids of the messages it deleted, so that caller can clear what this device cached for them
 */
export const deleteChatThread = async (db: AnyDrizzleDatabase, id: string): Promise<string[]> => {
  const deletedAt = nowIso()
  return db.transaction(async (tx) => {
    const messages = await tx
      .update(chatMessagesTable)
      .set({ ...clearNullableColumns(chatMessagesTable), deletedAt })
      .where(and(eq(chatMessagesTable.chatThreadId, id), isNull(chatMessagesTable.deletedAt)))
      .returning({ id: chatMessagesTable.id })
    await tx
      .update(chatThreadsTable)
      .set({ ...clearNullableColumns(chatThreadsTable), deletedAt })
      .where(and(eq(chatThreadsTable.id, id), isNull(chatThreadsTable.deletedAt)))
    return messages.map((message) => message.id)
  })
}

/**
 * Soft deletes chats outside projects and their associated messages.
 * Project chats, messages, and artifacts are preserved.
 * Scrubs all nullable columns for privacy
 * Only updates records that haven't been deleted yet to preserve original deletion datetimes
 * UI code deletes chats through `src/chats/delete-chats.ts`, which also clears the device cache for them.
 * @returns The ids of the messages it deleted, so that caller can clear what this device cached for them
 */
export const deleteNonProjectChatThreads = async (db: AnyDrizzleDatabase): Promise<string[]> => {
  const deletedAt = nowIso()
  const target = sql`${chatThreadsTable.projectId} IS NULL AND ${chatThreadsTable.deletedAt} IS NULL`
  return db.transaction(async (tx) => {
    const messages = await tx
      .update(chatMessagesTable)
      .set({ ...clearNullableColumns(chatMessagesTable), deletedAt })
      .where(
        and(
          isNull(chatMessagesTable.deletedAt),
          inArray(
            chatMessagesTable.chatThreadId,
            tx.select({ id: chatThreadsTable.id }).from(chatThreadsTable).where(target),
          ),
        ),
      )
      .returning({ id: chatMessagesTable.id })
    await tx
      .update(chatThreadsTable)
      .set({ ...clearNullableColumns(chatThreadsTable), deletedAt })
      .where(target)
    return messages.map((message) => message.id)
  })
}
