/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { LanguageModelV2Usage } from '@ai-sdk/provider'
import type { UIMessage } from 'ai'
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core'
import type { CompactionCheckpoint } from '../../agent-core/compaction'
import type { ChatMessage } from './types'

/** The metadata fields the DAL reads or maps; the app's `UIMessageMetadata` is a superset. */
export type ChatMessageMetadata = {
  modelId?: string
  usage?: LanguageModelV2Usage
  contextTokens?: number
  contextCompaction?: CompactionCheckpoint
}

/** Current UTC datetime as ISO 8601 string (e.g. for deletedAt). */
export const nowIso = (): string => new Date().toISOString()

export const convertUIMessageToDbChatMessage = (
  message: UIMessage,
  chatThreadId: string,
  parentId?: string | null,
): ChatMessage => {
  const metadata = message.metadata as ChatMessageMetadata | undefined

  return {
    id: message.id,
    parts: message.parts || [],
    role: message.role,
    content: message.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''),
    chatThreadId,
    modelId: metadata?.modelId ?? null,
    parentId: parentId ?? null,
    cache: null, // Cache is populated lazily by enrichment hooks
    metadata: metadata ?? null,
    deletedAt: null,
    userId: null,
  }
}

/**
 * Returns an object with nullable columns set to null for soft-delete data scrubbing.
 * Automatically detects and skips primary keys, foreign keys, unique columns, and deletedAt.
 *
 * @param table - Drizzle SQLite table definition
 * @returns Object with nullable columns set to null for data privacy
 *
 * @example
 * await db.update(usersTable)
 *   .set({ ...clearNullableColumns(usersTable), deletedAt: nowIso() })
 *   .where(eq(usersTable.id, userId))
 */
export const clearNullableColumns = <T extends SQLiteTable>(table: T): Partial<T['$inferInsert']> => {
  const cleared: Record<string, null> = {}

  const tableConfig = getTableConfig(table)

  // Get all foreign key column names
  const fkColumnNames = new Set(tableConfig.foreignKeys.flatMap((fk) => fk.reference().columns.map((col) => col.name)))

  // Get all primary key column names from composite primaryKey declarations
  const pkColumnNames = new Set(tableConfig.primaryKeys.flatMap((pk) => pk.columns.map((col) => col.name)))

  // Get all unique constraint column names from composite unique declarations
  const uniqueColumnNames = new Set(tableConfig.uniqueConstraints.flatMap((uc) => uc.columns.map((col) => col.name)))

  for (const [name, column] of Object.entries(table) as [string, SQLiteColumn][]) {
    if (!column?.dataType) {
      continue
    }
    // Skip deletedAt (handled separately by caller with new datetime)
    if (name === 'deletedAt') {
      continue
    }
    // although the BE ensures that the userId is always present, we gonna keep it for now for backwards compatibility
    if (name === 'userId') {
      continue
    }
    // Skip primary key columns (single-column via .primaryKey() or composite via primaryKey())
    if (column.primary || pkColumnNames.has(column.name)) {
      continue
    }
    // Skip foreign key columns (to maintain referential integrity)
    if (fkColumnNames.has(column.name)) {
      continue
    }
    // Skip unique columns (functional identifiers)
    if (column.isUnique || uniqueColumnNames.has(column.name)) {
      continue
    }
    // Skip required (not null) columns
    if (column.notNull) {
      continue
    }

    cleared[name] = null
  }

  return cleared as Partial<T['$inferInsert']>
}
