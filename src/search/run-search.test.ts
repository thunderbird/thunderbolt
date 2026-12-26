/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { sql } from 'drizzle-orm'
import { BunSQLiteDatabase } from '@/db/bun-sqlite-database'
import { defaultSkillWeather } from '@/defaults/skills'
import { buildCreateSql } from './fts-setup'
import { planSearchQuery } from './query-plan'
import { buildSearchStatement, runSearch } from './run-search'

const idAt = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`

describe('buildSearchStatement options', () => {
  const placeholders = (text: string) => text.split('?').length - 1

  it('binds one parameter per placeholder on both branches', () => {
    for (const query of ['hello', '東京の天気', 'sao 天気']) {
      const statement = buildSearchStatement(planSearchQuery(query), {
        excludeTypes: ['model'],
        includeTypes: ['chat', 'message'],
        limit: 10,
        offset: 20,
      })
      expect(placeholders(statement.sql)).toBe(statement.parameters.length)
      expect(statement.parameters.slice(-5)).toEqual(['model', 'chat', 'message', 10, 20])
    }
  })

  it('treats an empty includeTypes as matching nothing, not as no filter', () => {
    for (const query of ['hello', '東京の天気']) {
      const statement = buildSearchStatement(planSearchQuery(query), { includeTypes: [] })
      expect(statement.sql).toContain(' AND 0')
      expect(placeholders(statement.sql)).toBe(statement.parameters.length)
    }
  })

  it('defaults to a limit of 50 and no offset', () => {
    expect(buildSearchStatement(planSearchQuery('hello')).parameters.slice(-2)).toEqual([50, 0])
  })
})

describe('runSearch', () => {
  let database: BunSQLiteDatabase

  const index = (id: string, type: string, parentId: string | null, title: string, body: string) =>
    database.db.run(
      sql`INSERT INTO search_index(id, entity_type, parent_id, title, body) VALUES (${id}, ${type}, ${parentId}, ${title}, ${body})`,
    )

  beforeEach(async () => {
    database = new BunSQLiteDatabase()
    await database.initialize(':memory:')
    await database.db.run(sql.raw(buildCreateSql()))
  })

  afterEach(async () => {
    await database.close()
  })

  it('returns hits with type and parent id', async () => {
    await index(idAt(1), 'message', 't1', '', 'the quarterly report is ready')
    expect(await runSearch(database.db, 'quarterly')).toEqual([
      { id: idAt(1), type: 'message', title: '', snippet: expect.stringContaining('quarterly'), parentId: 't1' },
    ])
  })

  it('restricts results to includeTypes', async () => {
    await index(idAt(1), 'message', 't1', '', 'report body')
    await index(idAt(2), 'chat', null, 'report chat', '')
    await index(idAt(3), 'task', null, 'report task', '')
    const hits = await runSearch(database.db, 'report', { includeTypes: ['chat', 'task'] })
    expect(hits.map((hit) => hit.type).sort()).toEqual(['chat', 'task'])
  })

  it('returns nothing for an empty includeTypes', async () => {
    await index(idAt(1), 'chat', null, 'report chat', '')
    await index(idAt(2), 'model', null, 'report model', '')
    expect(await runSearch(database.db, 'report', { includeTypes: [] })).toEqual([])
    expect(await runSearch(database.db, '天気', { includeTypes: [] })).toEqual([])
  })

  it('pages with offset on the substring path, newest first', async () => {
    for (let i = 1; i <= 5; i++) {
      await index(idAt(i), 'chat', null, `天気 ${i}`, '')
    }
    const first = await runSearch(database.db, '天気', { limit: 2 })
    const second = await runSearch(database.db, '天気', { limit: 2, offset: 2 })
    const last = await runSearch(database.db, '天気', { limit: 2, offset: 4 })
    expect([...first, ...second, ...last].map((hit) => hit.id)).toEqual([5, 4, 3, 2, 1].map(idAt))
  })

  it('pages with offset on the MATCH path without repeats', async () => {
    for (let i = 1; i <= 5; i++) {
      await index(idAt(i), 'chat', null, `report ${i}`, '')
    }
    const first = await runSearch(database.db, 'report', { limit: 3 })
    const second = await runSearch(database.db, 'report', { limit: 3, offset: 3 })
    expect(new Set([...first, ...second].map((hit) => hit.id)).size).toBe(5)
    expect(second).toHaveLength(2)
  })

  it('never returns an unshipped built-in skill', async () => {
    await index('01996330-0000-7000-8000-000000000099', 'skill', null, 'Future guide', 'zebra')
    await index(defaultSkillWeather.id, 'skill', null, 'Weather', 'zebra')
    const hits = await runSearch(database.db, 'zebra')
    expect(hits.map((hit) => hit.id)).toEqual([defaultSkillWeather.id])
  })

  it('returns [] for an empty query', async () => {
    await index(idAt(1), 'chat', null, 'report', '')
    expect(await runSearch(database.db, '   ')).toEqual([])
  })
})
