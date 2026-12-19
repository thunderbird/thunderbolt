/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { sql } from 'drizzle-orm'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import {
  devicesTable,
  mcpSecretsTable,
  mcpServersTable,
  modelsSecretsTable,
  providerConnectionsTable,
  providerConnectionSecretsTable,
  settingsTable,
} from '@/db/tables'
import { buildCreateSql } from '@/search/fts-setup'
import { callTool, rpc, seedWorld, testDeps } from './test-helpers'

const sentinel = 'zq9sentinelvalue'

let ids: Awaited<ReturnType<typeof seedWorld>>

beforeAll(async () => {
  await setupTestDatabase()
  await resetTestDatabase()
  const db = getDb()
  ids = await seedWorld()
  await db
    .insert(providerConnectionsTable)
    .values({ id: 'pc1', provider: 'openai', name: sentinel, url: `https://${sentinel}.test` })
  await db.insert(providerConnectionSecretsTable).values({ id: 'pc1', credentials: sentinel })
  await db.insert(modelsSecretsTable).values({ modelId: 'm1', apiKey: sentinel })
  await db.insert(mcpServersTable).values({ id: 'mcp1', name: sentinel, url: `https://${sentinel}.test` })
  await db.insert(mcpSecretsTable).values({ id: 'mcp1', credentials: sentinel })
  await db.insert(devicesTable).values({ id: 'dev1', name: sentinel })
  await db.insert(settingsTable).values({ key: 'unrelated_setting', value: sentinel })
  // Index rows for the types search must drop, with the sentinel in each.
  await db.run(sql.raw(buildCreateSql()))
  for (const type of ['model', 'mcp', 'device']) {
    await db.run(
      sql`INSERT INTO search_index(id, entity_type, parent_id, title, body) VALUES (${`idx-${type}`}, ${type}, null, ${sentinel}, ${sentinel})`,
    )
  }
})
afterAll(teardownTestDatabase)

describe('data that must never be exposed', () => {
  it('holds the sentinel only in tables no tool reads', async () => {
    const rows = await getDb().select().from(settingsTable)
    expect(JSON.stringify(rows)).toContain(sentinel)
  })

  it('never shows up in any tool output', async () => {
    const calls: [string, Record<string, unknown>][] = [
      ['search', { query: sentinel }],
      ['list_chats', {}],
      ['get_chat', { id: ids.chatInProject }],
      ['list_messages', { chatId: ids.chatInProject }],
      ['get_message', { id: ids.msgFirst }],
      ['list_projects', {}],
      ['get_project', { id: ids.project }],
      ['list_tasks', { includeCompleted: true }],
      ['list_skills', {}],
      ['get_skill', { name: 'my-skill' }],
      ['list_automations', {}],
      ['get_automation', { id: ids.prompt }],
      ['list_agents', {}],
      ['get_memory', {}],
    ]
    const listed = (await rpc(testDeps(), 'tools/list')).result?.tools ?? []
    expect(calls.map(([name]) => name).sort()).toEqual(listed.map((tool) => tool.name).sort())
    expect(JSON.stringify(listed)).not.toContain(sentinel)
    for (const [name, args] of calls) {
      const { isError, text } = await callTool(testDeps(), name, args)
      expect({ name, isError }).toEqual({ name, isError: false })
      expect(text).not.toContain(sentinel)
    }
  })

  it('has no tool that reads those tables', async () => {
    const names = ((await rpc(testDeps(), 'tools/list')).result?.tools ?? []).map((tool) => tool.name).join(' ')
    for (const word of ['model', 'secret', 'connection', 'device', 'setting', 'mcp']) {
      expect(names).not.toContain(word)
    }
  })

  it('rejects an empty types list rather than searching every type', async () => {
    expect((await callTool(testDeps(), 'search', { query: sentinel, types: [] })).isError).toBe(true)
  })

  it('rejects search over the types that are never exposed', async () => {
    for (const type of ['model', 'mcp', 'device']) {
      expect((await callTool(testDeps(), 'search', { query: sentinel, types: [type] })).isError).toBe(true)
    }
  })
})
