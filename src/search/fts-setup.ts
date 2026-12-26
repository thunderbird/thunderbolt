/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CommonPowerSyncDatabase } from '@powersync/web'
// Import AppSchema from the schema module directly, NOT the `@/db/powersync`
// barrel: the barrel re-exports the connector/database SDK, and since this file
// is pulled into the entry bundle via `use-app-initialization`, the barrel
// import would drag the whole PowerSync SDK eager and defeat the dynamic import
// in `src/db/database.ts`.
import { AppSchema } from '@/db/powersync/schema'
import type { SearchEntityConfig } from './registry'
import { searchEntities, searchIndexVersion } from './registry'
import type { SearchEntityType } from './types'

/** The single unified FTS5 virtual table every search query runs against. */
const searchIndexTable = 'search_index'
/** Tiny bookkeeping table holding the built {@link searchIndexVersion}. */
const searchMetaTable = 'search_index_meta'
/**
 * Maps each indexed `(entity_type, id)` to its {@link searchIndexTable} rowid.
 * FTS5 can only look a row up by rowid or MATCH — a `WHERE id = ?` on an
 * UNINDEXED column scans the whole index — so without this map every write to an
 * indexed row, since each one removes the row's old entry first, would cost a full scan.
 */
const searchKeysTable = 'search_index_keys'
/** Column order shared by the create, trigger, and backfill statements. */
const indexColumns = 'id, entity_type, parent_id, title, body'
/**
 * Soft-delete column (snake_case DB name, as stored in the PowerSync `data`
 * blob). Rows whose `deleted_at` is non-null are excluded from the index;
 * tables without the column always index (json_extract yields NULL).
 */
const softDeleteColumn = 'deleted_at'

/**
 * Deterministic trigger names so a rebuild can drop the previous generation.
 * Older builds drop exactly these names when they rebuild, so a new trigger
 * needs a name they already drop, or it outlives a downgrade.
 */
const triggerNames = (type: SearchEntityType) => ({
  insert: `search_index_ai_${type}`,
  update: `search_index_au_${type}`,
  delete: `search_index_ad_${type}`,
})

/** Every trigger name this index generation installs, across all entities. */
const allTriggerNames = (): string[] => searchEntities.flatMap((cfg) => Object.values(triggerNames(cfg.type)))

/** The tables that make up one index generation. */
const indexTables = [searchIndexTable, searchKeysTable]

/** `json_extract` of a single field from a row's JSON `data` blob. */
const jsonExtract = (dataExpr: string, field: string): string => `json_extract(${dataExpr}, '$.${field}')`

/** Title column expression — the empty string when the entity declares no title field. */
const titleExpr = (cfg: SearchEntityConfig, dataExpr: string): string =>
  cfg.titleField === null ? `''` : jsonExtract(dataExpr, cfg.titleField)

/** Parent-id column expression — SQL `NULL` when the entity has no parent. */
const parentExpr = (cfg: SearchEntityConfig, dataExpr: string): string =>
  cfg.parentIdField === null ? 'NULL' : jsonExtract(dataExpr, cfg.parentIdField)

/**
 * Body column expression — every body field `json_extract`ed, coalesced to the
 * empty string (so one NULL field doesn't null the whole body) and joined by a
 * single space. The empty string when the entity declares no body fields.
 */
const bodyExpr = (cfg: SearchEntityConfig, dataExpr: string): string =>
  cfg.bodyFields.length === 0
    ? `''`
    : cfg.bodyFields.map((field) => `coalesce(${jsonExtract(dataExpr, field)}, '')`).join(` || ' ' || `)

/** Predicate that keeps only rows that are not soft-deleted. */
const notSoftDeleted = (dataExpr: string): string => `${jsonExtract(dataExpr, softDeleteColumn)} IS NULL`

/**
 * Predicate that keeps only rows the index should hold: not soft-deleted, and
 * not flagged hidden by {@link SearchEntityConfig.hiddenWhen}. The flag lives in
 * a JSON column, read only when it parses (`json_extract` throws on malformed
 * JSON, which would fail the write the trigger runs in).
 */
const isIndexable = (cfg: SearchEntityConfig, dataExpr: string): string => {
  if (!cfg.hiddenWhen) {
    return notSoftDeleted(dataExpr)
  }
  const column = jsonExtract(dataExpr, cfg.hiddenWhen.field)
  const hidden = `(CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${cfg.hiddenWhen.path}') END) IS 1`
  return `${notSoftDeleted(dataExpr)} AND NOT (${hidden})`
}

/**
 * The `CREATE VIRTUAL TABLE` statement for the unified FTS5 index. `id`,
 * `entity_type`, and `parent_id` are UNINDEXED (stored, not tokenized); `title`
 * and `body` are tokenized with unicode61.
 *
 * The tokenizer is deliberately locale-independent — the index holds user
 * content, whose language is independent of the UI language and routinely mixed
 * within one account, so a language change must never rebuild it.
 *
 * `remove_diacritics 2` folds combining marks, so `sao` finds `São` and `koln`
 * finds `Köln`. It leaves Japanese kana alone (`が` stays distinct from `か`).
 *
 * The porter stemmer was removed: it is an English-only stemmer, and
 * because it indexes *stems* while queries append a `*` prefix, prefixes longer
 * than the stem stopped matching — the palette blanked out mid-word (`run` hit,
 * `runn` missed, `running` hit again). Dropping it restores monotonic prefix
 * matching at the cost of cross-inflection recall (`runs` no longer finds
 * `running`).
 *
 * unicode61 cannot tokenize scripts that do not space their words; those are
 * matched with `LIKE` at query time instead. See `src/search/query-plan.ts`.
 */
export const buildCreateSql = (): string =>
  `CREATE VIRTUAL TABLE ${searchIndexTable} USING fts5(` +
  `id UNINDEXED, entity_type UNINDEXED, parent_id UNINDEXED, title, body, ` +
  `tokenize = 'unicode61 remove_diacritics 2')`

/**
 * The `CREATE TABLE` statement for {@link searchKeysTable}. `fts_rowid` is an
 * explicit INTEGER PRIMARY KEY so `VACUUM` cannot renumber it out from under
 * the index rows that carry it.
 */
const buildCreateKeysSql = (): string =>
  `CREATE TABLE ${searchKeysTable} (fts_rowid INTEGER PRIMARY KEY, entity_type TEXT NOT NULL, id TEXT NOT NULL, ` +
  `UNIQUE (entity_type, id))`

/**
 * Every table an index generation needs: the FTS5 table and its key map. The
 * triggers write both, so they need both.
 */
export const buildSchemaSql = (): string[] => [buildCreateSql(), buildCreateKeysSql()]

/** Predicate matching one entity row's entry in {@link searchKeysTable}. */
const keyMatch = (cfg: SearchEntityConfig, idExpr: string): string => `entity_type = '${cfg.type}' AND id = ${idExpr}`

/** Indexed lookup of the {@link searchIndexTable} rowid holding one entity row. */
const ftsRowidExpr = (cfg: SearchEntityConfig, idExpr: string): string =>
  `(SELECT fts_rowid FROM ${searchKeysTable} WHERE ${keyMatch(cfg, idExpr)})`

/**
 * The statements that remove one entity row's index entry: the FTS5 row by its
 * rowid, then its {@link searchKeysTable} entry. A row with no entry matches
 * nothing in either.
 * @param idExpr - SQL expression for the row id, such as `OLD.id`.
 */
export const buildRemoveSql = (cfg: SearchEntityConfig, idExpr: string): string[] => [
  `DELETE FROM ${searchIndexTable} WHERE rowid = ${ftsRowidExpr(cfg, idExpr)}`,
  `DELETE FROM ${searchKeysTable} WHERE ${keyMatch(cfg, idExpr)}`,
]

/**
 * The `AFTER INSERT/UPDATE/DELETE` triggers that keep {@link searchIndexTable}
 * in sync with one entity's internal backing table. Index rows are found through
 * {@link searchKeysTable}, scoped by the literal `entity_type` so deletes never
 * touch another entity's hits. The insert is conditional on {@link isIndexable}
 * (a `SELECT … WHERE` yields zero rows for a soft-deleted or hidden record), so on
 * UPDATE the remove-then-insert pair drops the index entry when `deleted_at` becomes
 * set, and re-adds it if it's cleared.
 *
 * The INSERT trigger removes first too: PowerSync applies synced rows with
 * `REPLACE INTO`, which replaces an existing row without firing the DELETE
 * trigger (with `recursive_triggers` off, SQLite's default), so the replaced
 * row's entry is still there. Doing that removal in the
 * AFTER trigger means an insert that never lands (`INSERT OR IGNORE`, an upsert
 * that resolves to UPDATE) leaves the existing entry alone.
 * @param internalName - The `ps_data__*` / `ps_data_local__*` backing table.
 */
export const buildTriggerSql = (cfg: SearchEntityConfig, internalName: string): string[] => {
  const names = triggerNames(cfg.type)
  const newIndexable = isIndexable(cfg, 'NEW.data')
  const remove = (idExpr: string) => buildRemoveSql(cfg, idExpr).join('; ')
  const insert = [
    `INSERT INTO ${searchKeysTable}(entity_type, id) SELECT '${cfg.type}', NEW.id WHERE ${newIndexable}`,
    `INSERT INTO ${searchIndexTable}(rowid, ${indexColumns}) SELECT ${ftsRowidExpr(cfg, 'NEW.id')}, ` +
      `NEW.id, '${cfg.type}', ${parentExpr(cfg, 'NEW.data')}, ${titleExpr(cfg, 'NEW.data')}, ${bodyExpr(cfg, 'NEW.data')} ` +
      `WHERE ${newIndexable}`,
  ].join('; ')
  // Metadata/cache/context writes must not rewrite the FTS row. Compare the
  // rendered index values, including NULLs and visibility (soft delete, hidden flag).
  const indexChanged = [
    'OLD.id IS NOT NEW.id',
    ...[titleExpr, parentExpr, bodyExpr].map(
      (expression) => `(${expression(cfg, 'OLD.data')}) IS NOT (${expression(cfg, 'NEW.data')})`,
    ),
    `(${isIndexable(cfg, 'OLD.data')}) IS NOT (${isIndexable(cfg, 'NEW.data')})`,
  ].join(' OR ')
  return [
    `CREATE TRIGGER ${names.insert} AFTER INSERT ON ${internalName} BEGIN ${remove('NEW.id')}; ${insert}; END`,
    `CREATE TRIGGER ${names.update} AFTER UPDATE ON ${internalName} WHEN ${indexChanged} BEGIN ${remove('OLD.id')}; ${insert}; END`,
    `CREATE TRIGGER ${names.delete} AFTER DELETE ON ${internalName} BEGIN ${remove('OLD.id')}; END`,
  ]
}

/**
 * The one-shot `INSERT … SELECT` pair that backfills existing rows of one entity,
 * skipping soft-deleted and hidden rows: first their {@link searchKeysTable} entries, then
 * the index rows under those rowids.
 */
export const buildBackfillSql = (cfg: SearchEntityConfig, internalName: string): string[] => [
  `INSERT INTO ${searchKeysTable}(entity_type, id) SELECT '${cfg.type}', id ` +
    `FROM ${internalName} WHERE ${isIndexable(cfg, 'data')}`,
  `INSERT INTO ${searchIndexTable}(rowid, ${indexColumns}) SELECT ${ftsRowidExpr(cfg, `${internalName}.id`)}, ` +
    `id, '${cfg.type}', ${parentExpr(cfg, 'data')}, ${titleExpr(cfg, 'data')}, ${bodyExpr(cfg, 'data')} ` +
    `FROM ${internalName} WHERE ${isIndexable(cfg, 'data')}`,
]

/** Drops the previous index generation: every entity trigger, the key map, then the table. */
export const buildDropSql = (): string[] => [
  ...allTriggerNames().map((name) => `DROP TRIGGER IF EXISTS ${name}`),
  `DROP TABLE IF EXISTS ${searchKeysTable}`,
  `DROP TABLE IF EXISTS ${searchIndexTable}`,
]

/** One `?` placeholder per value, comma-separated, for an `IN (…)` list. */
const placeholders = (values: readonly string[]): string => values.map(() => '?').join(', ')

/** Resolves an entity's PowerSync view name to its internal backing table. */
const resolveInternalName = (tableName: string): string => {
  const table = AppSchema.tables.find((candidate) => candidate.name === tableName)
  if (!table) {
    throw new Error(`[search] No PowerSync table registered for '${tableName}'`)
  }
  return table.internalName
}

/**
 * Idempotently builds the unified FTS5 search index and its sync triggers.
 *
 * Runs once at startup: if the index already exists at the current
 * {@link searchIndexVersion} it returns immediately. Otherwise it drops any
 * previous generation, recreates the virtual table and its key map, installs INSERT/UPDATE/DELETE
 * triggers on each entity's backing table, backfills existing rows, and records
 * the new version in {@link searchMetaTable}. Validation and rebuilding share a
 * write transaction so failed repairs roll back and concurrent callers serialize.
 */
export const createSearchIndex = async (
  powerSync: Pick<CommonPowerSyncDatabase, 'writeTransaction'>,
): Promise<void> => {
  await powerSync.writeTransaction(async (transaction) => {
    await transaction.execute(`CREATE TABLE IF NOT EXISTS ${searchMetaTable} (version INTEGER)`)

    const [meta] = await transaction.getAll<{ version: number }>(`SELECT version FROM ${searchMetaTable} LIMIT 1`)
    // Every trigger reads the key map, so without it every write to an indexed table throws and sync stalls.
    const tableRows = await transaction.getAll(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders(indexTables)})`,
      indexTables,
    )
    // Also confirm the per-entity triggers still exist: PowerSync can drop/recreate
    // its internal ps_data__* tables (resync, schema update), which silently takes
    // our triggers with them while the search_index table survives. Without this
    // check the version gate would short-circuit and the index would go stale.
    const expectedTriggers = allTriggerNames()
    const triggerRows = await transaction.getAll(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (${placeholders(expectedTriggers)})`,
      expectedTriggers,
    )
    if (
      tableRows.length === indexTables.length &&
      meta?.version === searchIndexVersion &&
      triggerRows.length === expectedTriggers.length
    ) {
      return
    }

    for (const statement of [...buildDropSql(), ...buildSchemaSql()]) {
      await transaction.execute(statement)
    }

    for (const cfg of searchEntities) {
      const internalName = resolveInternalName(cfg.tableName)
      for (const statement of [...buildTriggerSql(cfg, internalName), ...buildBackfillSql(cfg, internalName)]) {
        await transaction.execute(statement)
      }
    }

    await transaction.execute(`DELETE FROM ${searchMetaTable}`)
    await transaction.execute(`INSERT INTO ${searchMetaTable} (version) VALUES (${searchIndexVersion})`)
  })
}
