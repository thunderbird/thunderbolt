/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { DrizzleQuery } from '@powersync/drizzle-driver'
import type { InferSelectModel } from 'drizzle-orm'
import type { chatMessagesTable, chatThreadsTable, settingsTable, skillsTable } from '../tables'

/**
 * Helper type to make specific keys required (non-null).
 * Used to create application types from row types where certain fields
 * should be guaranteed to be present for non-deleted records.
 */
export type WithRequired<T, K extends keyof T> = T & { [P in K]-?: NonNullable<T[P]> }

export type ChatMessageRow = InferSelectModel<typeof chatMessagesTable>
export type ChatThreadRow = InferSelectModel<typeof chatThreadsTable>

export type SkillRow = InferSelectModel<typeof skillsTable>

export type Setting = InferSelectModel<typeof settingsTable>

export type ChatMessage = WithRequired<ChatMessageRow, 'content' | 'role' | 'chatThreadId'>
export type ChatThread = WithRequired<ChatThreadRow, 'isEncrypted' | 'wasTriggeredByAutomation'>

/**
 * Query usable with PowerSync's toCompilableQuery and direct await.
 * When awaited, resolves to T[] without manual cast.
 */
export type DrizzleQueryWithPromise<T> = DrizzleQuery<T> & PromiseLike<T[]>

/** Skills are user-authored slash commands. `enabled` defaults to 1; `pinnedOrder` is NULL when unpinned. */
export type Skill = WithRequired<SkillRow, 'name' | 'description' | 'instruction' | 'enabled'>
