/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import {
  chatMessagesTable,
  chatThreadsTable,
  mcpSecretsTable,
  mcpServersTable,
  providerConnectionsTable,
  providerConnectionSecretsTable,
} from '@/db/tables'
import { googleMcpServerIds } from '@/integrations/google-mcp/services'
import { providerCredentialBound } from '@/providers/credentials'
import type { ProviderCredentials } from '@/providers/types'
import { and, asc, count, eq, getTableColumns, gt, isNull, notInArray, type SQL } from 'drizzle-orm'
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { exportedTableNames, includedTables, tableImportSpecs, type IncludedTableName } from './table-specs'

/** What an export holds: everything, or one chat. */
export type ExportScope = { kind: 'full' } | { kind: 'chat'; threadId: string }

/** Rows read from the database per query. */
const exportPageSize = 1_000

/** Up to one page of a table's rows, in the Drizzle `select()` shape. */
export type RowPage = { table: IncludedTableName; rows: Record<string, unknown>[] }

type ChatMessageRow = typeof chatMessagesTable.$inferSelect

/**
 * The scheme and host of an MCP server URL: enough for its icon, without a path, query or credentials. A URL that
 * doesn't parse gives `''`, which drops it rather than risk sharing it; the icon then falls back to the generic one.
 */
export const urlOrigin = (url: string): string => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/** Metadata of messages saved before `mcpTools` existed, which named the servers in `mcpServers`. */
type StoredMessageMetadata = NonNullable<ChatMessageRow['metadata']> & { mcpServers?: unknown }

/**
 * Drops what a shared chat must not carry: the path and query of each MCP server URL a turn used (a hosted server's
 * URL can hold a token), the older `mcpServers` record of those servers, and the debug-capture link. Names and origins
 * stay, so tool calls still render.
 */
const shareableMetadata = (metadata: ChatMessageRow['metadata']): ChatMessageRow['metadata'] => {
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

/** API-key provider secrets bound to their connection, reduced to the key. OAuth grants require a new sign-in. */
const providerSecretRows = async (db: AnyDrizzleDatabase): Promise<Record<string, unknown>[]> => {
  const rows = await db
    .select(getTableColumns(providerConnectionSecretsTable))
    .from(providerConnectionSecretsTable)
    .innerJoin(providerConnectionsTable, eq(providerConnectionSecretsTable.id, providerConnectionsTable.id))
    .where(and(eq(providerConnectionsTable.authMethod, 'api_key'), providerCredentialBound))
  return rows.map((row) => ({
    ...row,
    credentials: JSON.stringify({
      apiKey: (JSON.parse(row.credentials ?? '{}') as ProviderCredentials).apiKey ?? '',
    }),
  }))
}

type PagedQuery = {
  table: SQLiteTable
  pk: SQLiteColumn
  pkField: string
  where?: SQL
}

/** Pages through a table by primary key (`pk > last ORDER BY pk LIMIT n`, never OFFSET), so memory holds one page. */
const forEachPage = async (
  db: AnyDrizzleDatabase,
  { table, pk, pkField, where }: PagedQuery,
  pageSize: number,
  onRows: (rows: Record<string, unknown>[]) => Promise<void>,
): Promise<void> => {
  const cursor: { after: string | null } = { after: null }
  for (;;) {
    const after = cursor.after === null ? undefined : gt(pk, cursor.after)
    const rows: Record<string, unknown>[] = await db
      .select()
      .from(table)
      .where(and(where, after))
      .orderBy(asc(pk))
      .limit(pageSize)
    if (rows.length > 0) {
      await onRows(rows)
    }
    if (rows.length < pageSize) {
      return
    }
    cursor.after = String(rows[rows.length - 1][pkField])
  }
}

/** The id column of each table whose rows the built-in Google servers own, keyed by table name. */
const googleOwnedIdColumns: Partial<Record<IncludedTableName, SQLiteColumn>> = {
  mcp_servers: mcpServersTable.id,
  mcp_secrets: mcpSecretsTable.id,
}

/** Google's built-in servers hold its OAuth grant, so like the other grants they need a new sign-in rather than export. */
const exportedRowsWhere = (name: IncludedTableName): SQL | undefined => {
  const googleOwnedId = googleOwnedIdColumns[name]
  return googleOwnedId && notInArray(googleOwnedId, [...googleMcpServerIds])
}

const tableQuery = (name: IncludedTableName): PagedQuery => {
  const { column, field } = tableImportSpecs[name].pk
  return { table: includedTables[name], pk: column, pkField: field, where: exportedRowsWhere(name) }
}

const chatMessagesWhere = (threadId: string) =>
  and(eq(chatMessagesTable.chatThreadId, threadId), isNull(chatMessagesTable.deletedAt))

/** A chat message as a shared chat carries it: no `userId`, and only shareable metadata. */
const shareableMessage = (row: Record<string, unknown>): Record<string, unknown> => {
  const { userId: _owner, metadata, ...message } = row
  return { ...message, metadata: shareableMetadata(metadata as ChatMessageRow['metadata']) }
}

/** Row totals for this scope, for progress. One count per table. */
export const countExportRows = async (db: AnyDrizzleDatabase, scope: ExportScope): Promise<number> => {
  if (scope.kind === 'chat') {
    const [messages] = await db
      .select({ value: count() })
      .from(chatMessagesTable)
      .where(chatMessagesWhere(scope.threadId))
    return 1 + (messages?.value ?? 0)
  }
  const totals = await Promise.all(
    exportedTableNames.map(async (name) => {
      if (name === 'provider_connection_secrets') {
        return (await providerSecretRows(db)).length
      }
      const [row] = await db.select({ value: count() }).from(includedTables[name]).where(exportedRowsWhere(name))
      return row?.value ?? 0
    }),
  )
  return totals.reduce((sum, value) => sum + value, 0)
}

/**
 * Calls `onPage` with pages of up to `pageSize` rows, keyed by primary key, so memory holds one page. There is no
 * read transaction, so sync isn't blocked. A full scope walks every included table; a chat scope gives the thread (if
 * it isn't deleted) without its `userId`, then the thread's messages that aren't deleted, each without `userId` and with only
 * shareable metadata. Throws when a chat scope's thread doesn't exist or is deleted.
 */
export const forEachExportRowPage = async (
  db: AnyDrizzleDatabase,
  scope: ExportScope,
  onPage: (page: RowPage) => Promise<void>,
  pageSize: number = exportPageSize,
): Promise<void> => {
  if (scope.kind === 'chat') {
    const thread = await db
      .select()
      .from(chatThreadsTable)
      .where(and(eq(chatThreadsTable.id, scope.threadId), isNull(chatThreadsTable.deletedAt)))
      .get()
    if (!thread) {
      throw new Error(`Chat ${scope.threadId} does not exist.`)
    }
    const { userId: _owner, ...threadRow } = thread
    await onPage({ table: 'chat_threads', rows: [threadRow] })
    await forEachPage(
      db,
      { ...tableQuery('chat_messages'), where: chatMessagesWhere(scope.threadId) },
      pageSize,
      (rows) => onPage({ table: 'chat_messages', rows: rows.map(shareableMessage) }),
    )
    return
  }
  for (const name of exportedTableNames) {
    if (name === 'provider_connection_secrets') {
      // A handful of rows, so one query keeps the join and the key-only rewrite simple.
      const rows = await providerSecretRows(db)
      if (rows.length > 0) {
        await onPage({ table: name, rows })
      }
      continue
    }
    await forEachPage(db, tableQuery(name), pageSize, (rows) => onPage({ table: name, rows }))
  }
}
