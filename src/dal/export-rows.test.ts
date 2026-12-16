/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable, settingsTable, tasksTable } from '@/db/tables'
import type { UIMessageMetadata } from '@/types'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { countExportRows, forEachExportRowPage, type ExportScope, type RowPage } from './export-rows'
import { saveProviderConnection } from './provider-connections'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

const collect = async (scope: ExportScope, pageSize?: number) => {
  const pages: RowPage[] = []
  await forEachExportRowPage(getDb(), scope, async (page) => void pages.push(page), pageSize)
  return pages
}

describe('forEachExportRowPage', () => {
  beforeEach(async () => {
    await resetTestDatabase()
  })

  it('pages a large table by primary key, every row once', async () => {
    const ids = Array.from({ length: 2500 }, (_, n) => `task-${String(n).padStart(4, '0')}`)
    for (let start = 0; start < ids.length; start += 500) {
      await getDb()
        .insert(tasksTable)
        .values(ids.slice(start, start + 500).map((id) => ({ id, item: 'x' })))
    }
    const pages = (await collect({ kind: 'full' })).filter(({ table }) => table === 'tasks')
    expect(pages.map(({ rows }) => rows.length)).toEqual([1000, 1000, 500])
    expect(pages.flatMap(({ rows }) => rows.map(({ id }) => id))).toEqual(ids)
    expect(await countExportRows(getDb(), { kind: 'full' })).toBe(2500)
  })

  it('pages settings by their key', async () => {
    await getDb()
      .insert(settingsTable)
      .values(['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, value: key })))
    const pages = (await collect({ kind: 'full' }, 2)).filter(({ table }) => table === 'settings')
    expect(pages.map(({ rows }) => rows.map(({ key }) => key))).toEqual([['a', 'b'], ['c', 'd'], ['e']])
  })

  it('keeps only the API key of a provider secret', async () => {
    await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Work',
      authMethod: 'api_key',
      credentials: { apiKey: 'sk-test', access_token: 'not-exported' },
    })
    const [page] = (await collect({ kind: 'full' })).filter(({ table }) => table === 'provider_connection_secrets')
    expect(page.rows).toHaveLength(1)
    expect(JSON.parse(page.rows[0].credentials as string)).toEqual({ apiKey: 'sk-test' })
  })

  it('gives a chat without owners, and only its live messages, paged', async () => {
    await getDb().insert(chatThreadsTable).values({ id: 'thread-1', title: 'Mine', userId: 'user-1' })
    await getDb()
      .insert(chatMessagesTable)
      .values([
        { id: 'm1', chatThreadId: 'thread-1', role: 'user', userId: 'user-1' },
        { id: 'm2', chatThreadId: 'thread-1', role: 'assistant', userId: 'user-1' },
        { id: 'm3', chatThreadId: 'thread-1', role: 'user', deletedAt: '2026-01-01' },
        { id: 'other', chatThreadId: 'thread-2', role: 'user' },
      ])
    const pages = await collect({ kind: 'chat', threadId: 'thread-1' }, 1)
    expect(pages.map(({ table, rows }) => [table, rows.map(({ id }) => id)])).toEqual([
      ['chat_threads', ['thread-1']],
      ['chat_messages', ['m1']],
      ['chat_messages', ['m2']],
    ])
    expect(pages.every(({ rows }) => rows.every((row) => !('userId' in row)))).toBe(true)
    expect(await countExportRows(getDb(), { kind: 'chat', threadId: 'thread-1' })).toBe(3)
  })

  it('leaves out MCP URL paths and debug links, which a shared chat must not carry', async () => {
    // Messages saved before `mcpTools` existed named their servers in `mcpServers`.
    const storedMetadata: UIMessageMetadata & { mcpServers: Record<string, { url: string }> } = {
      modelId: 'model-1',
      debugTranscript: {
        traceId: 'trace-1',
        engine: 'pi',
        modelId: 'model-1',
        modelName: 'Model',
        provider: 'custom',
        agentId: 'agent-1',
      },
      mcpTools: {
        docs_search: { name: 'Docs', url: 'https://user:pass@mcp.example.com/sse?token=secret', toolName: 'search' },
      },
      mcpServers: { docs: { url: 'https://mcp.example.com/sse?token=legacy-secret' } },
    }
    await getDb().insert(chatThreadsTable).values({ id: 'thread-1', title: 'Mine' })
    await getDb()
      .insert(chatMessagesTable)
      .values({ id: 'm1', chatThreadId: 'thread-1', role: 'assistant', metadata: storedMetadata })

    const pages = await collect({ kind: 'chat', threadId: 'thread-1' })
    const [message] = pages.find(({ table }) => table === 'chat_messages')?.rows ?? []

    expect(message.metadata).toEqual({
      modelId: 'model-1',
      mcpTools: { docs_search: { name: 'Docs', url: 'https://mcp.example.com', toolName: 'search' } },
    })
    expect(JSON.stringify(pages)).not.toContain('secret')
  })

  it('throws for a chat that does not exist', async () => {
    await expect(collect({ kind: 'chat', threadId: 'missing' })).rejects.toThrow()
  })
})
