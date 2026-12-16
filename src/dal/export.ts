/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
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
