/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultChatTitle } from '@/lib/constants'

import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { chatMessagesTable, chatThreadsTable } from '../db/tables'
import { clearNullableColumns, nowIso } from '../lib/utils'
import { type ChatThread, type Model } from '@/types'
import { getModel } from './models'
import type { DrizzleQueryWithPromise } from '@/types'
import { getChatActivityQuery, getChatLastActivityId } from './chat-activity-query'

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
   * deregistered — see the column comment in `src/db/tables.ts`.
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
 */
export const getAllChatThreads = (db: AnyDrizzleDatabase) => {
  const query = getChatActivityQuery(db)
  return query as typeof query & DrizzleQueryWithPromise<ChatThread>
}

/** Position of the last chat on a page; pass it back to fetch the next page. */
export type ChatThreadsCursor = { lastActivityId: string; id: string }

/**
 * One page of live chats in the same order as {@link getAllChatThreads}, optionally scoped to a project.
 * Keyset-paged on `(lastActivityId, id)`; fetches one extra row so callers can tell whether another page exists.
 */
export const getChatThreadsPage = async (
  db: AnyDrizzleDatabase,
  { projectId, limit, cursor }: { projectId?: string; limit: number; cursor?: ChatThreadsCursor },
) => {
  const filters: SQL[] = []
  if (projectId !== undefined) {
    filters.push(eq(chatThreadsTable.projectId, projectId))
  }
  if (cursor) {
    filters.push(sql`(${getChatLastActivityId(db)}, ${chatThreadsTable.id}) < (${cursor.lastActivityId}, ${cursor.id})`)
  }
  return getChatActivityQuery(db, and(...filters)).limit(limit + 1)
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
 * @param model - Resolved model (caller must fetch via getModel);
 *
 * `agentId` is optional on creation so the first message can persist the
 * user's currently-selected agent atomically. Without this, new threads were
 * created with `agentId: null` and a reload would fall back to the built-in
 * default — losing the user's selection.
 */
export const createChatThread = async (
  db: AnyDrizzleDatabase,
  data: Pick<ChatThread, 'contextSize' | 'id' | 'title' | 'triggeredBy' | 'wasTriggeredByAutomation'> &
    ChatThreadOrigin & { agentId?: string | null; isEncrypted?: 0 | 1 },
  _model: Model,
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
 * Gets a specific chat thread by ID or create a new one with the provided ID.
 *
 * Pass `agentId` so the thread row stores the user's currently-selected agent
 * on creation. Existing threads are returned untouched — caller is responsible
 * for any subsequent updates via `updateChatThread`.
 *
 * The legacy isEncrypted column is retained for sync compatibility; new chats use 0.
 *
 * Origin fields are grouped rather than trailing positionally: they are all
 * optional and all nullable, so `(db, id, model, null, projectId)` gave no
 * clue at the call site which null was which.
 */
export const getOrCreateChatThread = async (
  db: AnyDrizzleDatabase,
  id: string,
  modelId: string,
  {
    agentId = null,
    projectId = null,
    miniAppId = null,
    isEncrypted,
  }: ChatThreadOrigin & { agentId?: string | null; isEncrypted?: 0 | 1 } = {},
): Promise<ChatThread> => {
  const thread = await getChatThread(db, id)

  if (thread?.id) {
    return thread
  }

  const model = await getModel(db, modelId)
  if (!model) {
    throw new Error('No model found')
  }

  await createChatThread(
    db,
    {
      id,
      title: defaultChatTitle,
      contextSize: null,
      triggeredBy: null,
      wasTriggeredByAutomation: 0,
      agentId,
      projectId,
      miniAppId,
      isEncrypted,
    },
    model,
  )

  return (await getChatThread(db, id))! // We know the thread exists because we just created it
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
