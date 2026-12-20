/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { LockContext, type RawQueryResult, type SqliteRecord, type Transaction } from '@powersync/common'
import { AppSchema } from '@shared/sync/powersync-schema'
import type { SearchEntityConfig } from './registry'
import { buildBackfillSql, buildCreateSql, buildDropSql, buildTriggerSql, createSearchIndex } from './fts-setup'
import { searchEntities, searchIndexVersion } from './registry'

const configOf = (type: string): SearchEntityConfig => {
  const cfg = searchEntities.find((entity) => entity.type === type)
  if (!cfg) {
    throw new Error(`missing fixture config for '${type}'`)
  }
  return cfg
}

describe('buildCreateSql', () => {
  const sql = buildCreateSql()

  it('creates the single unified FTS5 virtual table', () => {
    expect(sql).toContain('CREATE VIRTUAL TABLE search_index USING fts5(')
  })

  it('marks id, entity_type, and parent_id UNINDEXED but leaves title/body tokenized', () => {
    expect(sql).toContain('id UNINDEXED')
    expect(sql).toContain('entity_type UNINDEXED')
    expect(sql).toContain('parent_id UNINDEXED')
    expect(sql).not.toContain('title UNINDEXED')
    expect(sql).not.toContain('body UNINDEXED')
  })

  it('uses a locale-independent, diacritic-folding unicode61 tokenizer', () => {
    expect(sql).toContain(`tokenize = 'unicode61 remove_diacritics 2'`)
  })

  it('does not stem: porter breaks prefix matching mid-word', () => {
    expect(sql).not.toContain('porter')
  })
})

describe('buildTriggerSql', () => {
  it('emits insert/update/delete triggers on the given internal table', () => {
    const [insert, update, remove] = buildTriggerSql(configOf('chat'), 'ps_data__chat_threads')
    expect(insert).toContain('CREATE TRIGGER search_index_ai_chat AFTER INSERT ON ps_data__chat_threads')
    expect(update).toContain('CREATE TRIGGER search_index_au_chat AFTER UPDATE ON ps_data__chat_threads')
    expect(remove).toContain('CREATE TRIGGER search_index_ad_chat AFTER DELETE ON ps_data__chat_threads')
  })

  it('inserts the literal entity_type and NEW.id', () => {
    const [insert] = buildTriggerSql(configOf('chat'), 'ps_data__chat_threads')
    expect(insert).toContain("SELECT NEW.id, 'chat',")
  })

  it('guards insert and update re-insert against soft-deleted rows (deleted_at not null)', () => {
    const [insert, update] = buildTriggerSql(configOf('chat'), 'ps_data__chat_threads')
    expect(insert).toContain(`WHERE json_extract(NEW.data, '$.deleted_at') IS NULL`)
    // the update deletes then conditionally re-inserts, so setting deleted_at
    // hard-deletes the index row and clearing it re-adds the row
    expect(update).toContain(`DELETE FROM search_index WHERE id = OLD.id AND entity_type = 'chat'`)
    expect(update).toContain(`WHERE json_extract(NEW.data, '$.deleted_at') IS NULL`)
  })

  it('maps the title field via json_extract on NEW.data', () => {
    const [insert] = buildTriggerSql(configOf('chat'), 'ps_data__chat_threads')
    expect(insert).toContain(`json_extract(NEW.data, '$.title')`)
  })

  it('uses an empty-string title when the entity has no title field (message)', () => {
    const [insert] = buildTriggerSql(configOf('message'), 'ps_data__chat_messages')
    // message has titleField null -> literal '' for title, no title json_extract
    expect(insert).not.toContain(`, json_extract(NEW.data, '$.title')`)
    expect(insert).toContain(`json_extract(NEW.data, '$.content')`)
  })

  it('maps parent_id via json_extract when the entity has a parent (message)', () => {
    const [insert] = buildTriggerSql(configOf('message'), 'ps_data__chat_messages')
    expect(insert).toContain(`json_extract(NEW.data, '$.chat_thread_id')`)
  })

  it('uses NULL for parent_id when the entity has no parent (chat)', () => {
    const [insert] = buildTriggerSql(configOf('chat'), 'ps_data__chat_threads')
    expect(insert).toContain('NULL')
    expect(insert).not.toContain(`json_extract(NEW.data, '$.chat_thread_id')`)
  })

  it('coalesces and space-joins multiple body fields (model)', () => {
    const [insert] = buildTriggerSql(configOf('model'), 'ps_data__models')
    expect(insert).toContain(
      `coalesce(json_extract(NEW.data, '$.description'), '') || ' ' || ` +
        `coalesce(json_extract(NEW.data, '$.vendor'), '') || ' ' || ` +
        `coalesce(json_extract(NEW.data, '$.model'), '')`,
    )
  })

  it('scopes the delete predicate to id AND the literal entity_type', () => {
    const [, update, remove] = buildTriggerSql(configOf('chat'), 'ps_data__chat_threads')
    expect(remove).toContain(`DELETE FROM search_index WHERE id = OLD.id AND entity_type = 'chat'`)
    // update re-syncs by deleting the old row first, then inserting
    expect(update).toContain(`DELETE FROM search_index WHERE id = OLD.id AND entity_type = 'chat'`)
    expect(update).toContain('INSERT INTO search_index')
  })
})

describe('buildBackfillSql', () => {
  it('selects from the internal table into the index with the literal entity_type', () => {
    const sql = buildBackfillSql(configOf('chat'), 'ps_data__chat_threads')
    expect(sql).toContain('INSERT INTO search_index(id, entity_type, parent_id, title, body) SELECT')
    expect(sql).toContain(`'chat'`)
    expect(sql).toContain('FROM ps_data__chat_threads')
  })

  it('reads fields from the bare data column (not NEW.data) in backfill', () => {
    const sql = buildBackfillSql(configOf('chat'), 'ps_data__chat_threads')
    expect(sql).toContain(`json_extract(data, '$.title')`)
    expect(sql).not.toContain('NEW.data')
  })

  it('skips soft-deleted rows in the backfill', () => {
    const sql = buildBackfillSql(configOf('chat'), 'ps_data__chat_threads')
    expect(sql).toContain(`FROM ps_data__chat_threads WHERE json_extract(data, '$.deleted_at') IS NULL`)
  })

  it('emits empty-string title and NULL parent for an entity lacking both (device)', () => {
    const sql = buildBackfillSql(configOf('device'), 'ps_data__devices')
    expect(sql).toContain(`json_extract(data, '$.name')`)
    expect(sql).not.toContain('parentId')
    expect(sql).toContain('NULL')
  })
})

describe('buildDropSql', () => {
  const statements = buildDropSql()

  it('drops every trigger for every registered entity, then the table last', () => {
    for (const cfg of searchEntities) {
      expect(statements).toContain(`DROP TRIGGER IF EXISTS search_index_ai_${cfg.type}`)
      expect(statements).toContain(`DROP TRIGGER IF EXISTS search_index_au_${cfg.type}`)
      expect(statements).toContain(`DROP TRIGGER IF EXISTS search_index_ad_${cfg.type}`)
    }
    expect(statements.at(-1)).toBe('DROP TABLE IF EXISTS search_index')
  })

  it('drops 3 triggers per entity plus one table statement', () => {
    expect(statements).toHaveLength(searchEntities.length * 3 + 1)
  })
})

// End-to-end smoke test: run the generated SQL against a real SQLite handle so a
// regression in the create/trigger/backfill/query round-trip is caught — the
// string assertions above can't. Uses a fake backing table that mirrors the
// PowerSync internal shape (an `id` column + a JSON `data` blob) rather than a
// real `ps_data__*` table; it can't catch a PowerSync-internal shape change (see
// the coupling caveat in AGENTS.md), but it proves the SQL itself works.
describe('FTS SQL end-to-end against real SQLite', () => {
  const modelCfg = configOf('model') // multi body-field entity: name + description/vendor/model
  const internalName = 'ps_data__models'

  type IndexRow = { id: string; title: string; snippet: string }

  const makeDb = (installTriggers = true): Database => {
    const db = new Database(':memory:')
    db.run(`CREATE TABLE ${internalName} (id TEXT PRIMARY KEY, data TEXT)`)
    db.run(buildCreateSql())
    if (installTriggers) {
      for (const statement of buildTriggerSql(modelCfg, internalName)) {
        db.run(statement)
      }
    }
    return db
  }

  const insertRow = (db: Database, id: string, data: Record<string, unknown>) => {
    db.run(`INSERT INTO ${internalName}(id, data) VALUES (?, ?)`, [id, JSON.stringify(data)])
  }

  const setData = (db: Database, id: string, data: Record<string, unknown>) => {
    db.run(`UPDATE ${internalName} SET data = ? WHERE id = ?`, [JSON.stringify(data), id])
  }

  const search = (db: Database, match: string): IndexRow[] =>
    db
      .query(
        `SELECT id, title, snippet(search_index, 4, '', '', '…', 15) AS snippet ` +
          `FROM search_index WHERE search_index MATCH ? ORDER BY bm25(search_index, 1.0, 1.0, 1.0, 10.0, 1.0), id`,
      )
      .all(match) as IndexRow[]

  it('indexes a row on insert and matches it by title and by every body field', () => {
    const db = makeDb()
    insertRow(db, 'gpt-4o', {
      name: 'GPT-4o',
      description: 'fast frontier model',
      vendor: 'openai',
      model: 'gpt-4o',
      deleted_at: null,
    })

    expect(search(db, 'gpt*').map((row) => row.id)).toEqual(['gpt-4o']) // title
    expect(search(db, 'frontier').map((row) => row.id)).toEqual(['gpt-4o']) // description body field
    expect(search(db, 'openai').map((row) => row.id)).toEqual(['gpt-4o']) // vendor body field
    db.close()
  })

  it('excludes soft-deleted rows from the index', () => {
    const db = makeDb()
    insertRow(db, 'live', { name: 'Live Model', deleted_at: null })
    insertRow(db, 'gone', { name: 'Gone Model', deleted_at: '2026-01-01T00:00:00Z' })

    expect(search(db, 'model*').map((row) => row.id)).toEqual(['live'])
    db.close()
  })

  it('re-syncs the index on update (a rename drops the old term and adds the new)', () => {
    const db = makeDb()
    insertRow(db, 'm1', { name: 'Alpha', deleted_at: null })
    setData(db, 'm1', { name: 'Beta', deleted_at: null })

    expect(search(db, 'alpha')).toHaveLength(0)
    expect(search(db, 'beta').map((row) => row.id)).toEqual(['m1'])
    db.close()
  })

  it('does not write the FTS index when only non-searchable fields or equivalent empty body fields change', () => {
    const db = makeDb()
    insertRow(db, 'm1', { name: 'Stable model', description: null, deleted_at: null })
    const totalChanges = () => (db.query('SELECT total_changes() AS count').get() as { count: number }).count
    const before = totalChanges()

    setData(db, 'm1', {
      name: 'Stable model',
      description: '',
      deleted_at: null,
      enabled: 0,
      metadata: { usage: { totalTokens: 1234 } },
      cache: { widget: 'cached result' },
    })

    // The backing row changes once; no writes reach the FTS shadow tables.
    expect(totalChanges() - before).toBe(1)
    expect(search(db, 'stable').map(({ id }) => id)).toEqual(['m1'])
    db.close()
  })

  it('keeps title and body updates searchable across NULL transitions', () => {
    const db = makeDb()
    insertRow(db, 'm1', { name: 'Original', description: null, deleted_at: null })

    setData(db, 'm1', { name: null, description: 'Replacement body', deleted_at: null })
    expect(search(db, 'original')).toHaveLength(0)
    expect(search(db, 'replacement').map(({ id }) => id)).toEqual(['m1'])

    setData(db, 'm1', { name: 'Restored', description: null, deleted_at: null })
    expect(search(db, 'replacement')).toHaveLength(0)
    expect(search(db, 'restored').map(({ id }) => id)).toEqual(['m1'])
    db.close()
  })

  it('updates the indexed identity even when the row data is unchanged', () => {
    const db = makeDb()
    insertRow(db, 'before', { name: 'Stable', deleted_at: null })

    db.run(`UPDATE ${internalName} SET id = ? WHERE id = ?`, ['after', 'before'])

    expect(search(db, 'stable').map(({ id }) => id)).toEqual(['after'])
    db.close()
  })

  it('updates a message parent while skipping metadata-only writes', () => {
    const db = new Database(':memory:')
    const messageTable = 'ps_data__chat_messages'
    db.run(`CREATE TABLE ${messageTable} (id TEXT PRIMARY KEY, data TEXT)`)
    db.run(buildCreateSql())
    for (const statement of buildTriggerSql(configOf('message'), messageTable)) {
      db.run(statement)
    }
    const insert = db.prepare(`INSERT INTO ${messageTable}(id, data) VALUES (?, ?)`)
    const update = db.prepare(`UPDATE ${messageTable} SET data = ? WHERE id = ?`)
    const data = { content: 'Searchable reply', chat_thread_id: 'first-chat', deleted_at: null }
    insert.run('message', JSON.stringify(data))
    const before = (db.query('SELECT total_changes() AS count').get() as { count: number }).count

    update.run(JSON.stringify({ ...data, metadata: { contextTokens: 1000 }, cache: { key: 'value' } }), 'message')
    expect((db.query('SELECT total_changes() AS count').get() as { count: number }).count - before).toBe(1)
    update.run(JSON.stringify({ ...data, chat_thread_id: 'second-chat' }), 'message')

    expect(db.query("SELECT id, parent_id FROM search_index WHERE search_index MATCH 'searchable'").all()).toEqual([
      { id: 'message', parent_id: 'second-chat' },
    ])
    db.close()
  })

  it('leaves hidden ask-answer messages out, whatever shape or state their metadata is in', () => {
    const db = new Database(':memory:')
    const messageTable = 'ps_data__chat_messages'
    db.run(`CREATE TABLE ${messageTable} (id TEXT PRIMARY KEY, data TEXT)`)
    db.run(buildCreateSql())
    for (const statement of buildTriggerSql(configOf('message'), messageTable)) {
      db.run(statement)
    }
    const insert = db.prepare(`INSERT INTO ${messageTable}(id, data) VALUES (?, ?)`)
    const row = (metadata: unknown) =>
      JSON.stringify({ content: 'Quizanswer text', chat_thread_id: 'chat', deleted_at: null, metadata })
    const hits = () =>
      (
        db.query("SELECT id FROM search_index WHERE search_index MATCH 'quizanswer' ORDER BY id").all() as {
          id: string
        }[]
      ).map(({ id }) => id)

    // A drizzle JSON column arrives as a JSON string; a nested object must work too.
    insert.run('hidden-string', row(JSON.stringify({ askAnswers: true })))
    insert.run('hidden-object', row({ askAnswers: true }))
    insert.run('plain', row(JSON.stringify({ modelId: 'm' })))
    insert.run('no-metadata', row(null))
    // Malformed metadata must not fail the write the trigger runs in.
    insert.run('malformed', row('{not json'))
    expect(hits()).toEqual(['malformed', 'no-metadata', 'plain'])

    db.run(`UPDATE ${messageTable} SET data = ? WHERE id = ?`, [row(JSON.stringify({ askAnswers: true })), 'plain'])
    expect(hits()).toEqual(['malformed', 'no-metadata'])
    db.close()
  })

  it('backfills messages without the hidden ask-answer ones', () => {
    const db = new Database(':memory:')
    const messageTable = 'ps_data__chat_messages'
    db.run(`CREATE TABLE ${messageTable} (id TEXT PRIMARY KEY, data TEXT)`)
    db.run(buildCreateSql())
    const data = { content: 'Quizanswer text', chat_thread_id: 'chat', deleted_at: null }
    db.run(`INSERT INTO ${messageTable}(id, data) VALUES (?, ?)`, ['shown', JSON.stringify(data)])
    db.run(`INSERT INTO ${messageTable}(id, data) VALUES (?, ?)`, [
      'hidden',
      JSON.stringify({ ...data, metadata: JSON.stringify({ askAnswers: true }) }),
    ])
    db.run(buildBackfillSql(configOf('message'), messageTable))

    expect(db.query("SELECT id FROM search_index WHERE search_index MATCH 'quizanswer'").all()).toEqual([
      { id: 'shown' },
    ])
    db.close()
  })

  it('skips index writes when a deleted row only changes its deletion timestamp', () => {
    const db = makeDb()
    insertRow(db, 'm1', { name: 'Deleted', deleted_at: 'first timestamp' })
    const before = (db.query('SELECT total_changes() AS count').get() as { count: number }).count

    setData(db, 'm1', { name: 'Deleted', deleted_at: 'later timestamp' })

    expect((db.query('SELECT total_changes() AS count').get() as { count: number }).count - before).toBe(1)
    expect(search(db, 'deleted')).toHaveLength(0)
    db.close()
  })

  it('drops the index row when a soft-delete lands via update and re-adds it when cleared', () => {
    const db = makeDb()
    insertRow(db, 'm1', { name: 'Gamma', deleted_at: null })

    setData(db, 'm1', { name: 'Gamma', deleted_at: 'yes' })
    expect(search(db, 'gamma')).toHaveLength(0)

    setData(db, 'm1', { name: 'Gamma', deleted_at: null })
    expect(search(db, 'gamma').map((row) => row.id)).toEqual(['m1'])
    db.close()
  })

  it('removes the index row on delete', () => {
    const db = makeDb()
    insertRow(db, 'm1', { name: 'Delta', deleted_at: null })
    db.run(`DELETE FROM ${internalName} WHERE id = ?`, ['m1'])

    expect(search(db, 'delta')).toHaveLength(0)
    db.close()
  })

  it('backfills pre-existing rows and skips soft-deleted ones', () => {
    const db = makeDb(false) // rows pre-exist before any trigger — the backfill must catch them
    insertRow(db, 'keep', { name: 'Keeper', deleted_at: null })
    insertRow(db, 'skip', { name: 'Skipper', deleted_at: 'yes' })
    db.run(buildBackfillSql(modelCfg, internalName))

    expect(search(db, 'keep*').map((row) => row.id)).toEqual(['keep'])
    expect(search(db, 'skip*')).toHaveLength(0)
    db.close()
  })
})

describe('createSearchIndex transactions', () => {
  /** Uses real SQLite rollback with a queue matching PowerSync's exclusive write-transaction contract. */
  const makeDatabase = (beforeExecute: (sql: string) => Promise<void>) => {
    const sqlite = new Database(':memory:')
    for (const cfg of searchEntities) {
      const table = AppSchema.tables.find((candidate) => candidate.name === cfg.tableName)!
      sqlite.run(`CREATE TABLE ${table.internalName} (id TEXT PRIMARY KEY, data TEXT)`)
    }
    const transaction = new (class extends LockContext implements Transaction {
      async executeRaw(sql: string, parameters: SQLQueryBindings[] = []): Promise<RawQueryResult> {
        await beforeExecute(sql)
        const statement = sqlite.query<SqliteRecord, SQLQueryBindings[]>(sql)
        const rows = statement.all(...parameters)
        const columnNames = statement.columnNames
        return { columnNames, rawRows: rows.map((row) => columnNames.map((name) => row[name])) }
      }
      async commit() {
        sqlite.run('COMMIT')
      }
      async rollback() {
        sqlite.run('ROLLBACK')
      }
    })()
    const queue: Promise<void>[] = []
    const powerSync: Parameters<typeof createSearchIndex>[0] = {
      writeTransaction: async <T>(callback: (tx: Transaction) => Promise<T>): Promise<T> => {
        const previous = queue.at(-1)
        const completion = Promise.withResolvers<void>()
        queue.push(completion.promise)
        await previous
        sqlite.run('BEGIN IMMEDIATE')
        try {
          const result = await callback(transaction)
          await transaction.commit()
          return result
        } catch (error) {
          await transaction.rollback()
          throw error
        } finally {
          completion.resolve()
        }
      },
    }
    return { sqlite, powerSync }
  }

  it('rolls back an interrupted same-version repair and retries without accepting a partial index', async () => {
    const lastEntity = searchEntities.at(-1)!
    const table = AppSchema.tables.find((candidate) => candidate.name === lastEntity.tableName)!
    const lastBackfill = buildBackfillSql(lastEntity, table.internalName)
    const failure = { enabled: false }
    const { sqlite, powerSync } = makeDatabase(async (sql) => {
      if (failure.enabled && sql === lastBackfill) {
        throw new Error('Interrupted last backfill')
      }
    })
    const insert = (id: string) =>
      sqlite.run(`INSERT INTO ${table.internalName} (id, data) VALUES (?, ?)`, [id, JSON.stringify({ item: id })])
    const indexedIds = () => sqlite.query('SELECT id FROM search_index ORDER BY id').all()
    const triggerCount = () =>
      sqlite.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'search_index_a%'").all().length
    try {
      insert('original')
      await createSearchIndex(powerSync)
      sqlite.run(`DROP TRIGGER search_index_ai_${lastEntity.type}`)
      insert('missed')
      failure.enabled = true

      await expect(createSearchIndex(powerSync)).rejects.toThrow('Interrupted last backfill')
      expect(indexedIds()).toEqual([{ id: 'original' }])
      expect(triggerCount()).toBe(searchEntities.length * 3 - 1)
      expect(sqlite.query('SELECT version FROM search_index_meta').all()).toEqual([{ version: searchIndexVersion }])

      failure.enabled = false
      await createSearchIndex(powerSync)
      expect(indexedIds()).toEqual([{ id: 'missed' }, { id: 'original' }])
      expect(triggerCount()).toBe(searchEntities.length * 3)
      insert('subsequent')
      expect(indexedIds()).toEqual([{ id: 'missed' }, { id: 'original' }, { id: 'subsequent' }])
    } finally {
      sqlite.close()
    }
  })

  it('validates inside the write lock so concurrent callers build only once', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const creates: string[] = []
    const { sqlite, powerSync } = makeDatabase(async (sql) => {
      if (sql === buildCreateSql()) {
        creates.push(sql)
        entered.resolve()
        await release.promise
      }
    })
    try {
      const first = createSearchIndex(powerSync)
      const second = createSearchIndex(powerSync)
      await entered.promise
      expect(creates).toHaveLength(1)
      release.resolve()
      await Promise.all([first, second])

      expect(creates).toHaveLength(1)
      expect(sqlite.query('SELECT version FROM search_index_meta').all()).toEqual([{ version: searchIndexVersion }])
      expect(
        sqlite.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'search_index_a%'").all(),
      ).toHaveLength(searchEntities.length * 3)
    } finally {
      release.resolve()
      sqlite.close()
    }
  })

  it('upgrades the previous index version once, preserving rows and installing the guarded triggers', async () => {
    const creates: string[] = []
    const { sqlite, powerSync } = makeDatabase(async (sql) => {
      if (sql === buildCreateSql()) {
        creates.push(sql)
      }
    })
    const config = configOf('chat')
    const table = AppSchema.tables.find((candidate) => candidate.name === config.tableName)!
    try {
      sqlite.run(`INSERT INTO ${table.internalName}(id, data) VALUES (?, ?)`, [
        'chat',
        JSON.stringify({ title: 'Existing title', deleted_at: null }),
      ])
      await createSearchIndex(powerSync)
      const updateTrigger = buildTriggerSql(config, table.internalName)[1]!
      sqlite.run('DROP TRIGGER search_index_au_chat')
      sqlite.run(updateTrigger.replace(/( AFTER UPDATE ON \S+) WHEN .+? BEGIN /, '$1 BEGIN '))
      sqlite.run('UPDATE search_index_meta SET version = ?', [searchIndexVersion - 1])

      await createSearchIndex(powerSync)
      await createSearchIndex(powerSync)

      expect(creates).toHaveLength(2)
      expect(sqlite.query('SELECT id, title FROM search_index').all()).toEqual([
        { id: 'chat', title: 'Existing title' },
      ])
      const before = (sqlite.query('SELECT total_changes() AS count').get() as { count: number }).count
      sqlite.run(`UPDATE ${table.internalName} SET data = json_set(data, '$.context_size', 500) WHERE id = 'chat'`)
      expect((sqlite.query('SELECT total_changes() AS count').get() as { count: number }).count - before).toBe(1)
      expect(sqlite.query('SELECT version FROM search_index_meta').all()).toEqual([{ version: searchIndexVersion }])
    } finally {
      sqlite.close()
    }
  })
})
