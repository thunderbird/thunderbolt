/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { localOnlyTables, syncedTables } from '@shared/sync/powersync-schema'
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core'

/** Every table name PowerSync knows about — synced and local-only. */
type AllTableName = keyof typeof syncedTables | keyof typeof localOnlyTables

/**
 * Tables intentionally excluded from the user-data export:
 * - `devices`: per-device trust state, meaningless on the importing device.
 * - `integrations_secrets`: third-party OAuth tokens (Google / Microsoft).
 *   The importing user re-authenticates instead.
 * - `agents_system`: backend-hydrated catalog, not user content.
 * - `org_*`: what the member's org gives them, refetched from the backend. An import would
 *   otherwise write another org's rows into the member's database.
 *
 * Typed against {@link AllTableName} so a future schema rename/removal trips
 * the compiler. Anything not in this list is included.
 */
const excludedFromExport = [
  'devices',
  'integrations_secrets',
  'agents_system',
  'org_policies',
  'org_mcp_servers',
  'org_skills',
  'org_agents',
] as const satisfies readonly AllTableName[]
type ExcludedTableName = (typeof excludedFromExport)[number]
export type IncludedTableName = Exclude<AllTableName, ExcludedTableName>

const isExcluded = (name: string): name is ExcludedTableName => (excludedFromExport as readonly string[]).includes(name)

/**
 * Flat name → Drizzle table map for every table the export walks. Built from
 * the same source of truth PowerSync uses, so adding a new table in
 * `shared/sync/powersync-schema.ts` automatically picks it up here — it'll appear
 * in exports unless added to {@link excludedFromExport}.
 *
 * Exported so the importer ({@link src/dal/import.ts}) can iterate the same
 * set without redefining it.
 */
export const includedTables = Object.fromEntries(
  Object.entries({
    ...syncedTables,
    ...Object.fromEntries(Object.entries(localOnlyTables).map(([name, def]) => [name, def.tableDefinition])),
  }).filter(([name]) => !isExcluded(name)),
  // `Object.fromEntries` returns `{ [k: string]: SQLiteTable }`, which TS won't directly cast to
  // `Record<IncludedTableName, SQLiteTable>` (finite key union — TS can't prove each named key is
  // present from a string-indexed source). Hence the `unknown` hop, per TS's own recovery hint.
) as unknown as Record<IncludedTableName, SQLiteTable>

/**
 * Names of the tables included in the export envelope. Frozen at module
 * load so callers can iterate without risking accidental mutation.
 */
export const exportedTableNames: readonly IncludedTableName[] = Object.freeze(
  Object.keys(includedTables) as IncludedTableName[],
)

type PkSpec = {
  /** Drizzle column reference, used in `WHERE` clauses. */
  column: SQLiteColumn
  /** JS/TypeScript field name on the row — sometimes differs from the SQL column name. */
  field: string
}

/**
 * Find the single primary-key column on a Drizzle table and the JS field name
 * that exposes it. Throws if the table doesn't have exactly one PK column —
 * every table in {@link includedTables} satisfies that today, and a future
 * composite-PK table would need bespoke import logic anyway.
 *
 * Exported for unit-test coverage of the failure branches; not part of the
 * public DAL API.
 */
export const derivePkSpec = (tableName: string, table: SQLiteTable): PkSpec => {
  const config = getTableConfig(table)
  const pkColumns = config.columns.filter((c) => c.primary)
  if (pkColumns.length !== 1) {
    throw new Error(
      `Table "${tableName}" must have exactly one primary-key column for import (found ${pkColumns.length}).`,
    )
  }
  const column = pkColumns[0] as SQLiteColumn
  // Drizzle exposes each column as an enumerable string-keyed property on the
  // table; match by reference to recover the JS field name (which can differ
  // from the SQL column name — e.g. `settingsTable.key` maps to SQL `id`).
  // Skip Drizzle's internal `_` config bag so it never collides with a column ref.
  const candidates = Object.entries(table as unknown as Record<string, unknown>).filter(([key]) => key !== '_')
  const entry = candidates.find(([, value]) => value === column)
  if (!entry) {
    throw new Error(`Could not derive JS field name for the primary key of "${tableName}".`)
  }
  return { column, field: entry[0] }
}

export type TableImportSpec = {
  pk: PkSpec
  /** True when the table has a `user_id` column (every synced table; secret tables omit it). */
  hasUserId: boolean
}

/**
 * Per-table import spec, derived once at module load from the same
 * `includedTables` map the exporter walks. New tables in
 * `shared/sync/powersync-schema.ts` automatically pick up an import spec — no
 * duplicate hardcoded list to keep in sync.
 */
export const tableImportSpecs = Object.fromEntries(
  (Object.entries(includedTables) as Array<[IncludedTableName, SQLiteTable]>).map(([name, table]) => [
    name,
    {
      pk: derivePkSpec(name, table),
      hasUserId: getTableConfig(table).columns.some((c) => c.name === 'user_id'),
    },
  ]),
) as Record<IncludedTableName, TableImportSpec>

/**
 * Local-only credential tables. A file row replaces the local row outright, so
 * a partial row can never keep a local key while rewriting where it is bound.
 */
export const secretTableNames: ReadonlySet<string> = new Set(['models_secrets', 'mcp_secrets', 'agents_secrets'])

/** Whether `name` is a table the export writes and the import reads. */
export const isIncludedTableName = (name: string): name is IncludedTableName =>
  (exportedTableNames as readonly string[]).includes(name)

/** Every table that holds saved keys or tokens: the {@link secretTableNames} and `provider_connection_secrets`. */
export const credentialTableNames: ReadonlySet<string> = new Set([...secretTableNames, 'provider_connection_secrets'])

/** 0 for `provider_connections`, 2 for the credential tables, 1 for everything else. */
const importRank = (name: string): number => {
  if (name === 'provider_connections') {
    return 0
  }
  return credentialTableNames.has(name) ? 2 : 1
}

/**
 * The order tables are read and written in: provider_connections first (secrets are checked against it), then every
 * other non-secret table, then provider_connection_secrets and the secretTableNames tables. Never alphabetical, because
 * provider_connection_secrets sorts before provider_connections. Stable within each group.
 */
export const importTableOrder = <T extends string>(tableNames: readonly T[]): T[] =>
  [...tableNames].sort((a, b) => importRank(a) - importRank(b))
