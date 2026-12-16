/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getActiveLocale } from '@/i18n/active-locale'
import { getFormatters } from '@/i18n/format'
import { isRecord } from '@/lib/utils'
import { eq, getTableColumns } from 'drizzle-orm'
import { exportFormat, exportSchemaVersion } from './export'
import {
  importTableOrder,
  includedTables,
  isIncludedTableName,
  secretTableNames,
  tableImportSpecs,
  type IncludedTableName,
} from './table-specs'
import { createSensitiveSummary, type SensitiveSummary } from './sensitive-summary'
import { bindCredentialDestinations } from './credential-destinations'
import {
  chatTablesOf,
  createBackupRekey,
  detectChatImport,
  rekeyChat,
  type ChatFileSummary,
  type RowMappers,
} from './chat-import'
import { providerConnectionsTable } from '@/db/tables'
import { credentialBinding } from '@/providers/credentials'
import { providerTypes } from '@/providers/types'
import { getProviderDefinition } from '@/providers/registry'
import { normalizeProviderConnectionUrl } from './provider-connections'
import { z } from 'zod'

export type ImportResult = {
  schemaVersion: typeof exportSchemaVersion
  /** Number of rows upserted per included table. Omitted tables had zero rows in the file. */
  tables: Partial<Record<IncludedTableName, { upserted: number }>>
  /** Table keys present in the file that the importer didn't recognize (forward-compat with future schemaVersions). */
  ignoredTableNames: string[]
  /** Saved provider keys left out because their connection was missing or didn't match, or the key couldn't be read. */
  skippedSecrets: number
}

export class ImportFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportFormatError'
  }
}

const importedProviderConnection = z.object({
  id: z.string().min(1),
  provider: z.enum(providerTypes),
  name: z.string().refine((name) => name.trim().length > 0),
  authMethod: z.enum(['oauth', 'api_key']),
  url: z.string().nullable(),
  enabled: z.union([z.literal(0), z.literal(1)]),
  updatedAt: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)))
    .nullable()
    .optional(),
})

/** What a provider secret is checked against: the connection it belongs to. */
export type ProviderConnectionLike = Pick<
  typeof providerConnectionsTable.$inferSelect,
  'provider' | 'authMethod' | 'url'
>

/**
 * Imported connections must satisfy the same routing policy as newly authorized ones. Returns the validated
 * connection, so a reader can check the archive's secrets against it before anything is written.
 */
export const validateProviderConnectionForImport = (row: Record<string, unknown>): ProviderConnectionLike => {
  const result = importedProviderConnection.safeParse(row)
  if (!result.success) {
    throw new ImportFormatError('Invalid provider connection metadata.')
  }
  const connection = result.data
  if (
    (connection.authMethod === 'oauth' &&
      (!getProviderDefinition(connection.provider).oauth || connection.id !== `oauth:${connection.provider}`)) ||
    (connection.authMethod === 'api_key' && connection.id.startsWith('oauth:'))
  ) {
    throw new ImportFormatError('Invalid provider connection metadata.')
  }
  try {
    if (connection.url !== normalizeProviderConnectionUrl(connection.provider, connection.url)) {
      throw new ImportFormatError('Invalid provider connection metadata.')
    }
  } catch {
    // URL parser errors may contain user-entered credentials.
    throw new ImportFormatError('Invalid provider connection metadata.')
  }
  return { provider: connection.provider, authMethod: connection.authMethod, url: connection.url }
}

/** The stored connection a provider secret belongs to, if any. */
export const storedProviderConnection = (
  db: AnyDrizzleDatabase,
  id: string,
): Promise<ProviderConnectionLike | undefined> =>
  db
    .select({
      provider: providerConnectionsTable.provider,
      authMethod: providerConnectionsTable.authMethod,
      url: providerConnectionsTable.url,
    })
    .from(providerConnectionsTable)
    .where(eq(providerConnectionsTable.id, id))
    .get()

/** The API key a provider secret row holds, or null when it holds none that can be read. */
const apiKeyOf = (serialized: unknown): string | null => {
  if (typeof serialized !== 'string') {
    return null
  }
  try {
    const credentials: unknown = JSON.parse(serialized)
    return isRecord(credentials) && typeof credentials.apiKey === 'string' ? credentials.apiKey : null
  } catch {
    return null
  }
}

/**
 * How a provider secret row restores: the row to write, `ignored` for a connection that isn't an API-key one (OAuth
 * grants always require sign-in on this device), or `unmatched` when its connection is missing, its binding isn't that
 * connection's, or its key can't be read.
 */
export type ProviderSecretImport = { id: string; binding: string; credentials: string } | 'ignored' | 'unmatched'

/** Restore only explicitly entered API keys, and only under the connection they were saved for. */
export const providerSecretForImport = (
  connection: ProviderConnectionLike | undefined,
  row: Record<string, unknown>,
  id: string,
): ProviderSecretImport => {
  if (!connection) {
    return 'unmatched'
  }
  if (connection.authMethod !== 'api_key' || !connection.provider) {
    return 'ignored'
  }
  const binding = credentialBinding({
    provider: connection.provider,
    authMethod: connection.authMethod,
    url: connection.url,
  })
  const apiKey = apiKeyOf(row.credentials)
  if (row.binding !== binding || apiKey === null) {
    return 'unmatched'
  }
  return { id, binding, credentials: JSON.stringify({ apiKey, sessionRevision: crypto.randomUUID() }) }
}

export type ExportSummary = {
  /** Total row count across every array-valued bucket in `tables`. */
  totalRows: number
  /** Locale-formatted `exportedAt`, or null if it's missing / unparseable. */
  exportedAtLabel: string | null
  /** Email of the exporting user, or null if it's missing / not a string. */
  sourceEmail: string | null
  /**
   * `true` when both `sourceEmail` and the importing user's email are present
   * and differ (case-insensitively). The UI uses this to flag a cross-account
   * import in the confirm dialog. Stays `false` when either side is missing
   * — better to under-warn than to false-positive on legacy exports.
   */
  accountMismatch: boolean
  /** The chat the file holds when it holds exactly one, so the dialog can say so. Null for a full backup. */
  chat: ChatFileImport | null
  /** The memory document the import writes, or null when it writes none (a single-chat file writes only its chat). */
  memoryContent: string | null
  /** What a full backup changes about how the app connects to services. Null for a chat. */
  sensitive: SensitiveSummary | null
}

const settingsRow = z.object({ key: z.string(), value: z.string().nullable().optional().catch(null) })

/**
 * The memory document in a file's settings rows, read from the file so it never depends on what the account held.
 * The importer writes rows in order, so the last memory row that carries a value is the one that lands; a row
 * without one updates only its other columns.
 */
export const importedMemoryContent = z
  .array(settingsRow.nullable().catch(null))
  .catch([])
  .transform((rows) => rows.findLast((row) => row?.key === 'memory_content' && row.value !== undefined)?.value ?? null)

/** An account as an export names it or a session knows it; signed out, both are null. */
export type AccountIdentity = { id: string | null; email: string | null }

/** The importing user, plus this device's id, which keys a chat copied in while signed out. */
export type ImportingUser = AccountIdentity & { deviceId: string }

/** A single-chat file, and whether importing it adds a copy under new ids rather than updating the chat in place. */
export type ChatFileImport = ChatFileSummary & { isCopy: boolean }

/** Who a copied chat's ids are derived for: the user, or this device when signed out. */
export const importOwnerKey = (currentUser: ImportingUser): string =>
  // The prefix keeps a device key from ever equalling a user id.
  currentUser.id ?? `device:${currentUser.deviceId}`

const emailsMatch = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** The exporting account named in a file's `user`, with missing and empty values as null. */
const sourceIdentity = (exportedBy: unknown): AccountIdentity => {
  const nonEmpty = (value: unknown) => (typeof value === 'string' && value ? value : null)
  return isRecord(exportedBy)
    ? { id: nonEmpty(exportedBy.id), email: nonEmpty(exportedBy.email) }
    : { id: null, email: null }
}

/**
 * Whether the file came from the importing account. Emails decide when both sides have one, as for
 * `accountMismatch`: an account deleted and recreated gets a new id, but its old rows went with the deletion, so their
 * ids are free again. Otherwise only equal, non-empty user ids match. A signed-out side never matches, because rows
 * made while signed out are uploaded by whichever account signs in first, and their ids may already be owned.
 *
 * The file states its own exporter, so this is a claim, not proof. A forged claim only keeps the file's own ids.
 */
export const isSameAccount = (exportedBy: unknown, currentUser: AccountIdentity): boolean => {
  const source = sourceIdentity(exportedBy)
  if (source.email && currentUser.email) {
    return emailsMatch(source.email, currentUser.email)
  }
  return source.id !== null && source.id === currentUser.id
}

/**
 * Whether a signed-in importer's file names an account other than theirs, so a full backup's chats, projects and
 * automations need ids of their own. A backup that names no exporter (older or hand-made files, or an export made with
 * no session) keeps its ids, as does one imported with no user id: re-keying those would duplicate a user's own
 * restore. Stricter than the single-chat rule, which copies unless {@link isSameAccount}.
 */
export const isOtherAccount = (exportedBy: unknown, currentUser: AccountIdentity): boolean => {
  const source = sourceIdentity(exportedBy)
  return (
    currentUser.id !== null && (source.id !== null || source.email !== null) && !isSameAccount(exportedBy, currentUser)
  )
}

/** The file's tables with each row mapped by its table's mapper. Non-record rows pass through for the row check. */
const mapTables = (tables: Record<string, unknown>, mappers: RowMappers): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(tables).map(([name, rows]) => {
      const mapper = isIncludedTableName(name) ? mappers[name] : undefined
      return [name, mapper && Array.isArray(rows) ? rows.map((row) => (isRecord(row) ? mapper(row) : row)) : rows]
    }),
  )

/** The tables to write: a chat file's own, re-keyed when it is a copy, or a backup's, mapped when it is from another account. */
const importedTables = (
  tables: Record<string, unknown>,
  chat: ReturnType<typeof chatFileImport>,
  backupMappers: RowMappers | null,
  ownerKey: string,
): Record<string, unknown> => {
  if (chat) {
    return chat.isCopy ? rekeyChat(tables, ownerKey, { renameFiles: false }) : chatTablesOf(tables)
  }
  return backupMappers ? mapTables(tables, backupMappers) : tables
}

/** The single chat a file holds, if it holds one, and whether it imports as a copy. Shared by preview and import. */
const chatFileImport = (payload: Record<string, unknown>, currentUser: AccountIdentity): ChatFileImport | null => {
  const chat = isRecord(payload.tables) ? detectChatImport(payload.tables, payload.kind) : null
  return chat && { ...chat, isCopy: !isSameAccount(payload.user, currentUser) }
}

/**
 * Read-only preview of an import envelope for the confirmation dialog.
 *
 * Returns `null` when the payload doesn't look like a valid v1 Thunderbolt
 * export (wrong shape, wrong format slug, wrong/unsupported `schemaVersion`,
 * or missing `tables`). The UI uses that to refuse the preview without
 * having to re-implement envelope checks; the full
 * {@link importUserData} validator covers the same ground at write time.
 *
 * Pass `currentUser` to enable cross-account detection. `accountMismatch`
 * is set when the envelope's email and the session email both exist and
 * differ; email (not `user.id`) is its comparison field, because better-auth
 * assigns a new id when an account is deleted and recreated, but the same
 * human's email stays stable. `chat` describes a single-chat file; its
 * `isCopy` follows {@link isSameAccount}, which falls back to user ids.
 */
export const summarizeExportEnvelope = (
  payload: unknown,
  currentUser: AccountIdentity = { id: null, email: null },
): ExportSummary | null => {
  if (!isRecord(payload)) {
    return null
  }
  if (payload.format !== exportFormat) {
    return null
  }
  if (payload.schemaVersion !== exportSchemaVersion) {
    return null
  }
  if (!isRecord(payload.tables)) {
    return null
  }
  const totalRows = Object.values(payload.tables).reduce<number>(
    (sum, value) => sum + (Array.isArray(value) ? value.length : 0),
    0,
  )
  const chat = chatFileImport(payload, currentUser)
  const sensitive = createSensitiveSummary()
  Object.entries(payload.tables).forEach(([table, rows]) => Array.isArray(rows) && sensitive.add(table, rows))
  return buildExportSummary(
    {
      totalRows,
      exportedAt: payload.exportedAt,
      user: payload.user,
      chat,
      memoryContent: chat ? null : importedMemoryContent.parse(payload.tables.settings),
      sensitive: chat ? null : sensitive.result(),
    },
    currentUser,
  )
}

/**
 * The preview the confirm dialog shows, from what a file states and what was counted in it. Shared by the JSON and
 * archive paths, so their dialogs say the same things.
 */
export const buildExportSummary = (
  file: {
    totalRows: number
    exportedAt: unknown
    user: unknown
    chat: ChatFileImport | null
    memoryContent: string | null
    sensitive: SensitiveSummary | null
  },
  currentUser: AccountIdentity,
): ExportSummary => {
  const { email: sourceEmail } = sourceIdentity(file.user)
  return {
    totalRows: file.totalRows,
    exportedAtLabel: formatExportedAt(file.exportedAt),
    sourceEmail,
    accountMismatch: isAccountMismatch(sourceEmail, currentUser),
    chat: file.chat,
    memoryContent: file.memoryContent,
    sensitive: file.sensitive,
  }
}

/** The date an export names, formatted for the active locale, or null when it's missing or unparseable. */
const formatExportedAt = (exportedAt: unknown): string | null => {
  if (typeof exportedAt !== 'string') {
    return null
  }
  const parsed = new Date(exportedAt)
  return Number.isNaN(parsed.getTime()) ? null : getFormatters(getActiveLocale()).date(parsed)
}

/** Whether both sides name an email and they differ. Missing either one never warns. */
const isAccountMismatch = (sourceEmail: string | null, currentUser: AccountIdentity): boolean =>
  sourceEmail !== null && currentUser.email !== null && !emailsMatch(sourceEmail, currentUser.email)

/**
 * Keep only the table's own columns, then drop the file's `userId` and either re-stamp it from the current session
 * (tables with a `user_id` column) or omit it entirely (secret tables, which have no such column). The file's value
 * is never trusted: backups carry the source user's id, but a tampered or cross-account file would otherwise plant a
 * foreign id in the local DB until backend reconciliation. A column the table doesn't have (from a newer app, or a
 * hand-edited file) is dropped rather than failing the import.
 *
 * The backend's PowerSync upload route enforces the same invariant from the
 * JWT (see `backend/src/dal/powersync.ts`).
 */
const sanitizeRowForImport = (
  row: Record<string, unknown>,
  columns: ReadonlySet<string>,
  hasUserId: boolean,
  currentUserId: string | null,
): Record<string, unknown> => {
  const known = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'userId' && columns.has(key)))
  return hasUserId ? { ...known, userId: currentUserId } : known
}

export type RowImportContext = {
  currentUserId: string | null
  /**
   * The rows are a copy's: a copied chat's, or the re-keyed tables of a backup from another account. A stored thread,
   * project or trigger with the same id is never updated, and a stored message only when it belongs to this copy (see
   * {@link isStoredCopyRow}), so a crafted id can never overwrite another row.
   */
  isCopy?: boolean
}

/**
 * Whether the stored row `stored`, found under the id the copy `incoming` row was derived to, belongs to that copy. A
 * message must sit in the copy's thread (the derived thread id, which every message of the file names). A thread,
 * project or trigger has no marker of its own, so a stored one is never updated.
 */
const isStoredCopyRow = (
  tableName: IncludedTableName,
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
): boolean => {
  return tableName === 'chat_messages' && stored.chatThreadId === incoming.chatThreadId
}

/**
 * The checks every imported row passes before anything is written: it's an object with a string primary key, and a
 * provider connection follows the routing policy. Throws {@link ImportFormatError} otherwise.
 */
export const checkImportRow = (
  tableName: IncludedTableName,
  value: unknown,
): { row: Record<string, unknown>; pkValue: string } => {
  if (!isRecord(value)) {
    throw new ImportFormatError(`Row in table "${tableName}" is not an object.`)
  }
  const { field: pkField } = tableImportSpecs[tableName].pk
  const pkValue = value[pkField]
  if (typeof pkValue !== 'string') {
    throw new ImportFormatError(`Row in "${tableName}" is missing string primary key "${pkField}".`)
  }
  if (tableName === 'provider_connections') {
    validateProviderConnectionForImport(value)
  }
  return { row: value, pkValue }
}

/**
 * Validates and upserts one table's rows into `tx`, returning how many it wrote, and how many provider secrets it
 * skipped because their connection, already written or stored, didn't match (see {@link providerSecretForImport}). A
 * row in the file replaces the stored one; a secret row replaces it outright. Throws {@link ImportFormatError} for a
 * row that isn't an object or lacks its string primary key.
 */
export const importRowBatch = async (
  tx: AnyDrizzleDatabase,
  tableName: IncludedTableName,
  rows: readonly unknown[],
  ctx: RowImportContext,
): Promise<{ upserted: number; skippedSecrets: number }> => {
  const table = includedTables[tableName]
  const { pk, hasUserId } = tableImportSpecs[tableName]
  const { column: pkColumn } = pk
  const isSecret = secretTableNames.has(tableName)
  const columns: ReadonlySet<string> = new Set(Object.keys(getTableColumns(table)))
  const counts = { upserted: 0, skippedSecrets: 0 }

  for (const value of rows) {
    const { row, pkValue } = checkImportRow(tableName, value)
    const sanitized =
      tableName === 'provider_connection_secrets'
        ? providerSecretForImport(await storedProviderConnection(tx, pkValue), row, pkValue)
        : sanitizeRowForImport(row, columns, hasUserId, ctx.currentUserId)
    if (sanitized === 'unmatched') {
      counts.skippedSecrets += 1
      continue
    }
    if (sanitized === 'ignored') {
      continue
    }
    const existing: unknown = await tx.select().from(table).where(eq(pkColumn, pkValue)).get()
    if (existing && ctx.isCopy && !(isRecord(existing) && isStoredCopyRow(tableName, existing, sanitized))) {
      continue
    }
    if (existing && isSecret) {
      await tx.delete(table).where(eq(pkColumn, pkValue))
    }
    if (existing && !isSecret) {
      await tx.update(table).set(sanitized).where(eq(pkColumn, pkValue))
    } else {
      await tx.insert(table).values(sanitized)
    }
    counts.upserted += 1
  }
  return counts
}

/**
 * Restore a previously-exported envelope into the local DB.
 *
 * Semantics:
 * - **Upsert.** Each row is written by checking for an existing PK row, then
 *   either `UPDATE` (imported file wins) or `INSERT`. Local rows whose PK is
 *   *not* in the file are left untouched. We deliberately avoid Drizzle's
 *   `onConflictDoUpdate`: PowerSync presents synced tables as SQLite views,
 *   and SQLite forbids `INSERT ... ON CONFLICT DO UPDATE` on a view ("cannot
 *   UPSERT a view"). The SELECT + UPDATE/INSERT split works on both real
 *   tables and PowerSync views.
 * - **`userId` re-stamped.** Tables with a `user_id` column have their
 *   row's `userId` overwritten with `currentUser.id`; the value in the file
 *   is never trusted. A signed-out import uses `null`, preserving local
 *   ownership. Tables without `user_id` (the secret tables) are unaffected.
 * - **Soft-deleted rows preserved.** `deletedAt` is written verbatim, so a
 *   row exported in the trash stays in the trash after import.
 * - **Secrets stay bound to their destination.** A secret row in the file
 *   replaces the local one outright instead of merging. A local secret the file
 *   omits stays bound to the URL it was saved for, so a parent row the file
 *   points elsewhere no longer reads it.
 * - **Atomic.** Wrapped in a single `db.transaction`; any per-row failure
 *   rolls back every preceding write in this call.
 * - **A single-chat file writes only the chat.** Its other tables are listed in `ignoredTableNames`, so a file shown
 *   as "one chat" can't change settings, models or servers. If {@link isSameAccount} doesn't tie it to the importing
 *   account, the chat gets ids of its own (see {@link rekeyChat}), keyed by the user, or by the device when signed
 *   out, because the backend would drop rows whose ids another account owns. Re-importing under the same key
 *   updates the copy's messages, but a stored thread, or a message that isn't part of this copy (see
 *   {@link isStoredCopyRow}), is left as it is, so a crafted id can't overwrite another row.
 * - **A full backup from another account re-keys its chats.** When {@link isOtherAccount} says so, threads,
 *   messages, projects and triggers get ids of their own as above, a thread's `projectId` follows its project (see
 *   {@link createBackupRekey}), and those tables are written like a chat copy (see {@link isStoredCopyRow}). Other tables upsert as usual.
 * - **Forward-compatible.** Table keys the importer doesn't recognize (e.g.
 *   tables added in a future schemaVersion) are surfaced in
 *   `ignoredTableNames` but otherwise ignored.
 *
 * Throws {@link ImportFormatError} for envelope problems (wrong format,
 * unsupported schemaVersion, missing `tables`, missing/non-string primary
 * key on a row). Any other thrown error propagates as-is after rollback.
 */
export const importUserData = async (
  db: AnyDrizzleDatabase,
  payload: unknown,
  currentUser: ImportingUser,
): Promise<ImportResult> => {
  if (!isRecord(payload)) {
    throw new ImportFormatError('Import file is not a JSON object.')
  }
  if (payload.format !== exportFormat) {
    throw new ImportFormatError(
      `Import file is not a Thunderbolt export (expected format "${exportFormat}", got "${String(payload.format)}").`,
    )
  }
  if (payload.schemaVersion !== exportSchemaVersion) {
    throw new ImportFormatError(
      `Unsupported export schemaVersion ${String(payload.schemaVersion)}. This app reads version ${exportSchemaVersion}.`,
    )
  }
  if (!isRecord(payload.tables)) {
    throw new ImportFormatError('Import file is missing the `tables` object.')
  }

  const chat = chatFileImport(payload, currentUser)
  const ownerKey = importOwnerKey(currentUser)
  const backupMappers =
    !chat && isOtherAccount(payload.user, currentUser) ? createBackupRekey(ownerKey, { renameFiles: false }) : null
  const fileTables = importedTables(payload.tables, chat, backupMappers, ownerKey)
  const ignoredTableNames: string[] = chat
    ? Object.entries(payload.tables)
        .filter(([name, rows]) => !(name in fileTables) && Array.isArray(rows) && rows.length > 0)
        .map(([name]) => name)
    : []
  const tableCounts: Partial<Record<IncludedTableName, { upserted: number }>> = {}
  const skipped = { secrets: 0 }

  await db.transaction(async (tx) => {
    // Before the upsert local credentials bind to the URLs they had; after it, rows from an
    // older backup bind to the restored URLs and re-spelled URLs keep their credential.
    await bindCredentialDestinations(tx)
    // Metadata must be restored before checking credential bindings, regardless of JSON key order.
    const tables: Record<string, unknown> = fileTables
    for (const tableName of importTableOrder(Object.keys(tables))) {
      const rows = tables[tableName]
      if (!isIncludedTableName(tableName)) {
        ignoredTableNames.push(tableName)
        continue
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        continue
      }
      const { upserted, skippedSecrets } = await importRowBatch(tx, tableName, rows, {
        currentUserId: currentUser.id,
        isCopy: chat ? chat.isCopy : backupMappers !== null && tableName in backupMappers,
      })
      skipped.secrets += skippedSecrets
      if (upserted > 0) {
        tableCounts[tableName] = { upserted }
      }
    }
    await bindCredentialDestinations(tx)
  })

  return {
    schemaVersion: exportSchemaVersion,
    tables: tableCounts,
    ignoredTableNames,
    skippedSecrets: skipped.secrets,
  }
}
