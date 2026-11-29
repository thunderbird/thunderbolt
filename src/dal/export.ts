/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { and, eq, isNull } from 'drizzle-orm'
import { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import { forEachExportRowPage } from './export-rows'
import { exportedTableNames, type IncludedTableName } from './table-specs'

export const exportFormat = 'thunderbolt-export'
/** The version of the JSON (v1) envelope. The backup archive is version 2 (see `archive-format.ts`). */
export const exportSchemaVersion = 1

/**
 * Backup envelope produced by {@link exportUserData}. See
 * `docs/internals/architecture/export-format.md` for the spec.
 *
 * `tables` is keyed by the precise included-table union (auto-derived from
 * the PowerSync schema minus the excluded tables), so the importer
 * gets type-safe access to known buckets. Row shapes are intentionally
 * `unknown[]` — the envelope stays decoupled from future column additions.
 */
export type UserDataExport = {
  format: typeof exportFormat
  schemaVersion: typeof exportSchemaVersion
  exportedAt: string
  user: { id: string; email: string | null }
  tables: Record<IncludedTableName, unknown[]>
}

/** The envelope fields every export starts with. */
const envelopeHeader = (attributedTo: UserDataExport['user']): Omit<UserDataExport, 'tables'> => ({
  format: exportFormat,
  schemaVersion: exportSchemaVersion,
  exportedAt: new Date().toISOString(),
  user: { id: attributedTo.id, email: attributedTo.email },
})

/**
 * Returns a structural snapshot of every row in the local DB that a user
 * would expect in a backup: synced user content + user-typed credentials.
 * Soft-deleted rows are included — restore logic decides what to do with
 * them. The whole envelope is held in memory. The app no longer writes it (it
 * exports the archive), but tests and e2e fixtures build v1 backups with it.
 *
 * No `userId` filter is applied: the local SQLite file already contains
 * exactly one user's data (PowerSync only syncs down rows the JWT is allowed
 * to see, and anonymous / standalone DBs never see other users at all).
 *
 * `attributedTo` is stamped into the envelope's `user` field as metadata —
 * it does not scope the query in any way.
 */
export const exportUserData = async (
  db: AnyDrizzleDatabase,
  attributedTo: UserDataExport['user'],
): Promise<UserDataExport> => {
  const tables = new Map<IncludedTableName, unknown[]>(exportedTableNames.map((name) => [name, []]))
  await forEachExportRowPage(db, { kind: 'full' }, async ({ table, rows }) => {
    tables.get(table)?.push(...rows)
  })
  return {
    ...envelopeHeader(attributedTo),
    tables: Object.fromEntries(tables) as Record<IncludedTableName, unknown[]>,
  }
}

/** Marks a file that holds one chat, so the importer knows it even if later formats add tables to it. */
export const chatExportKind = 'chat'

type ExportedChatThreadRow = Omit<typeof chatThreadsTable.$inferSelect, 'userId'>
type ExportedChatMessageRow = Omit<typeof chatMessagesTable.$inferSelect, 'userId'>

/** A {@link UserDataExport} envelope holding one chat: its thread row and that thread's messages. */
export type ChatExport = Omit<UserDataExport, 'tables'> & {
  kind: typeof chatExportKind
  tables: { chat_threads: [ExportedChatThreadRow]; chat_messages: ExportedChatMessageRow[] }
}

/**
 * The scheme and host of an MCP server URL: enough for its icon, without a path, query or credentials. A URL that
 * doesn't parse gives `''`, which drops it rather than risk sharing it; the icon then falls back to the generic one.
 */
const urlOrigin = (url: string): string => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/** Metadata of messages saved before `mcpTools` existed, which named the servers in `mcpServers`. */
type StoredMessageMetadata = NonNullable<ExportedChatMessageRow['metadata']> & { mcpServers?: unknown }

/**
 * Drops what a shared chat must not carry: the path and query of each MCP server URL a turn used (a hosted server's
 * URL can hold a token), the older `mcpServers` record of those servers, and the debug-capture link. Names and origins
 * stay, so tool calls still render.
 */
const shareableMetadata = (metadata: ExportedChatMessageRow['metadata']): ExportedChatMessageRow['metadata'] => {
  if (!metadata) {
    return metadata
  }
  const {
    debugTranscript: _debugTranscript,
    mcpServers: _legacyMcpServers,
    mcpTools,
    ...rest
  }: StoredMessageMetadata = metadata
  if (!mcpTools) {
    return rest
  }
  return {
    ...rest,
    mcpTools: Object.fromEntries(
      Object.entries(mcpTools).map(([key, tool]) => [key, { ...tool, url: urlOrigin(tool.url) }]),
    ),
  }
}

/**
 * Snapshot of one chat in the backup envelope, for sharing a single conversation: every message the thread holds,
 * edited-away branches included and soft-deleted ones left out, as the chat itself shows them. Rows carry no `userId`, which the importer stamps anyway; the envelope still names
 * the exporter, which the importer needs to tell its own chat from someone else's. Throws when the thread doesn't
 * exist.
 */
export const exportChatThread = async (
  db: AnyDrizzleDatabase,
  threadId: string,
  attributedTo: UserDataExport['user'],
): Promise<ChatExport> => {
  const thread = await db.select().from(chatThreadsTable).where(eq(chatThreadsTable.id, threadId)).get()
  if (!thread) {
    throw new Error(`Chat ${threadId} does not exist.`)
  }
  const messages = await db
    .select()
    .from(chatMessagesTable)
    .where(and(eq(chatMessagesTable.chatThreadId, threadId), isNull(chatMessagesTable.deletedAt)))
  const { userId: _threadOwner, ...threadRow } = thread
  return {
    ...envelopeHeader(attributedTo),
    kind: chatExportKind,
    tables: {
      chat_threads: [threadRow],
      chat_messages: messages.map(({ userId: _messageOwner, metadata, ...message }) => ({
        ...message,
        metadata: shareableMetadata(metadata),
      })),
    },
  }
}
