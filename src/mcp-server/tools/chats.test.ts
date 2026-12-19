/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import { sql } from 'drizzle-orm'
import { buildCreateSql } from '@/search/fts-setup'
import { callTool, idAt, seedWorld, testDeps } from '../test-helpers'

type Page = { items: Record<string, unknown>[]; nextCursor?: string }

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

let ids: Awaited<ReturnType<typeof seedWorld>>
beforeEach(async () => {
  await resetTestDatabase()
  ids = await seedWorld()
})

describe('list_chats', () => {
  it('lists chats newest activity first with their fields', async () => {
    const { data } = await callTool(testDeps(), 'list_chats')
    const { items } = data as Page
    expect(items.map((item) => item.id)).toEqual([ids.chatInProject, ids.chatLoose])
    expect(items[0]).toMatchObject({
      title: 'Launch plan',
      projectId: ids.project,
      agentId: 'thunderbolt-built-in',
      createdAt: new Date(1_760_000_002_000).toISOString(),
    })
    expect(items[0].lastActivityAt).toBe(new Date(1_760_000_006_000).toISOString())
  })

  it('filters by project and pages with a cursor', async () => {
    const byProject = (await callTool(testDeps(), 'list_chats', { projectId: ids.project })).data as Page
    expect(byProject.items.map((item) => item.id)).toEqual([ids.chatInProject])

    const first = (await callTool(testDeps(), 'list_chats', { limit: 1 })).data as Page
    expect(first.items).toHaveLength(1)
    expect(first.nextCursor).toBeDefined()
    const second = (await callTool(testDeps(), 'list_chats', { limit: 1, cursor: first.nextCursor })).data as Page
    expect(second.items.map((item) => item.id)).toEqual([ids.chatLoose])
    expect(second.nextCursor).toBeUndefined()
  })

  it('rejects a junk cursor', async () => {
    expect(await callTool(testDeps(), 'list_chats', { cursor: 'junk' })).toMatchObject({
      isError: true,
      text: 'Invalid cursor',
    })
  })

  it('rejects a limit over 200', async () => {
    expect((await callTool(testDeps(), 'list_chats', { limit: 201 })).isError).toBe(true)
  })
})

describe('get_chat', () => {
  it('returns the chat with its project name', async () => {
    const { data } = await callTool(testDeps(), 'get_chat', { id: ids.chatInProject })
    expect(data).toMatchObject({ id: ids.chatInProject, title: 'Launch plan', projectName: 'Apollo' })
  })

  it('has a null project name for a loose chat and errors for a missing one', async () => {
    expect((await callTool(testDeps(), 'get_chat', { id: ids.chatLoose })).data).toMatchObject({ projectName: null })
    expect(await callTool(testDeps(), 'get_chat', { id: 'nope' })).toMatchObject({
      isError: true,
      text: 'Chat not found',
    })
  })

  it('treats a soft-deleted chat as not found', async () => {
    await getDb().run(sql`UPDATE chat_threads SET deleted_at = '2026-01-01' WHERE id = ${ids.chatLoose}`)
    expect((await callTool(testDeps(), 'get_chat', { id: ids.chatLoose })).isError).toBe(true)
  })
})

describe('list_messages', () => {
  it('lists visible messages oldest first and hides ask answers', async () => {
    const { items } = (await callTool(testDeps(), 'list_messages', { chatId: ids.chatInProject })).data as Page
    expect(items.map((item) => item.id)).toEqual([ids.msgFirst, ids.msgSecond])
    expect(items[0]).toMatchObject({ role: 'user', text: 'hello rocket' })
    expect(items[0].truncated).toBeUndefined()
  })

  it('pages with a cursor', async () => {
    const first = (await callTool(testDeps(), 'list_messages', { chatId: ids.chatInProject, limit: 1 })).data as Page
    const second = (
      await callTool(testDeps(), 'list_messages', { chatId: ids.chatInProject, limit: 1, cursor: first.nextCursor })
    ).data as Page
    expect(second.items.map((item) => item.id)).toEqual([ids.msgSecond])
    expect(second.nextCursor).toBeUndefined()
  })

  it('cuts long text at 8000 characters and flags it', async () => {
    await getDb()
      .insert(chatMessagesTable)
      .values({ id: idAt(20), chatThreadId: ids.chatLoose, role: 'assistant', content: 'z'.repeat(9_000) })
    const { items } = (await callTool(testDeps(), 'list_messages', { chatId: ids.chatLoose })).data as Page
    expect((items[0].text as string).length).toBe(8_000)
    expect(items[0].truncated).toBe(true)
  })

  it('errors for a missing chat', async () => {
    expect(await callTool(testDeps(), 'list_messages', { chatId: 'nope' })).toMatchObject({ isError: true })
  })
})

describe('get_message', () => {
  it('returns a message', async () => {
    const { data } = await callTool(testDeps(), 'get_message', { id: ids.msgFirst })
    expect(data).toMatchObject({
      id: ids.msgFirst,
      chatId: ids.chatInProject,
      role: 'user',
      text: 'hello rocket',
      offset: 0,
      totalLength: 12,
    })
  })

  it('walks a long message with nextOffset', async () => {
    const content = 'abcdefghij'.repeat(9_000)
    await getDb()
      .insert(chatMessagesTable)
      .values({ id: idAt(21), chatThreadId: ids.chatLoose, role: 'assistant', content })
    let out = ''
    let offset: number | undefined = 0
    while (offset !== undefined) {
      const { data, text } = await callTool(testDeps(), 'get_message', { id: idAt(21), offset })
      expect(text).not.toContain('error')
      const chunk = data as { text: string; nextOffset?: number; totalLength: number }
      expect(chunk.totalLength).toBe(content.length)
      out += chunk.text
      offset = chunk.nextOffset
    }
    expect(out).toBe(content)
  })

  it('hides ask answers and missing messages', async () => {
    expect((await callTool(testDeps(), 'get_message', { id: ids.msgAskAnswer })).isError).toBe(true)
    expect((await callTool(testDeps(), 'get_message', { id: 'nope' })).text).toBe('Message not found')
  })
})

describe('search', () => {
  const index = (id: string, type: string, parentId: string | null, title: string, body: string) =>
    getDb().run(
      sql`INSERT INTO search_index(id, entity_type, parent_id, title, body) VALUES (${id}, ${type}, ${parentId}, ${title}, ${body})`,
    )

  beforeEach(async () => {
    await getDb().run(sql.raw(buildCreateSql()))
    await index(idAt(30), 'chat', null, 'Rocket plans', '')
    await index(idAt(31), 'message', ids.chatInProject, '', 'the rocket is ready')
    await index(idAt(32), 'task', null, 'Rocket fuel', '')
  })

  it('returns hits with the chat id on messages', async () => {
    const { items } = (await callTool(testDeps(), 'search', { query: 'rocket' })).data as Page
    expect(items.map((item) => item.type).sort()).toEqual(['chat', 'message', 'task'])
    expect(items.find((item) => item.type === 'message')).toMatchObject({ chatId: ids.chatInProject })
  })

  it('restricts by type and pages by offset', async () => {
    const onlyChats = (await callTool(testDeps(), 'search', { query: 'rocket', types: ['chat'] })).data as Page
    expect(onlyChats.items.map((item) => item.type)).toEqual(['chat'])

    const first = (await callTool(testDeps(), 'search', { query: 'rocket', limit: 2 })).data as Page
    expect(first.items).toHaveLength(2)
    const second = (await callTool(testDeps(), 'search', { query: 'rocket', limit: 2, cursor: first.nextCursor }))
      .data as Page
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeUndefined()
  })

  it('rejects an empty types list instead of searching every type', async () => {
    expect((await callTool(testDeps(), 'search', { query: 'rocket', types: [] })).isError).toBe(true)
  })

  it('rejects types that are never exposed', async () => {
    for (const type of ['model', 'mcp', 'device']) {
      expect((await callTool(testDeps(), 'search', { query: 'rocket', types: [type] })).isError).toBe(true)
    }
  })

  it('never returns a model, mcp or device row even without a type filter', async () => {
    await index(idAt(33), 'model', null, 'Rocket model', '')
    await index(idAt(34), 'mcp', null, 'Rocket mcp', '')
    await index(idAt(35), 'device', null, 'Rocket device', '')
    const { items } = (await callTool(testDeps(), 'search', { query: 'rocket' })).data as Page
    expect(items.map((item) => item.type)).not.toContain('model')
    expect(items.map((item) => item.type)).not.toContain('mcp')
    expect(items.map((item) => item.type)).not.toContain('device')
  })
})

describe('paging at scale', () => {
  it('list_messages returns 50 by default and pages through every message once', async () => {
    await getDb()
      .insert(chatMessagesTable)
      .values(
        Array.from({ length: 120 }, (_, n) => ({
          id: idAt(3_000 + n),
          chatThreadId: ids.chatLoose,
          role: 'user' as const,
          content: `m${n}`,
        })),
      )
    const first = (await callTool(testDeps(), 'list_messages', { chatId: ids.chatLoose })).data as Page
    expect(first.items).toHaveLength(50)
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = (await callTool(testDeps(), 'list_messages', { chatId: ids.chatLoose, limit: 200, cursor }))
        .data as Page
      seen.push(...page.items.map((item) => item.id as string))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toEqual(Array.from({ length: 120 }, (_, n) => idAt(3_000 + n)))
  })

  it('list_messages stops a page at the size budget', async () => {
    await getDb()
      .insert(chatMessagesTable)
      .values(
        Array.from({ length: 30 }, (_, n) => ({
          id: idAt(4_000 + n),
          chatThreadId: ids.chatLoose,
          role: 'assistant' as const,
          content: 'w'.repeat(7_000),
        })),
      )
    const page = (await callTool(testDeps(), 'list_messages', { chatId: ids.chatLoose })).data as Page
    expect(page.items.length).toBeLessThan(30)
    expect(page.nextCursor).toBeDefined()
  })

  it('search returns 50 by default and pages to the end without repeats', async () => {
    await getDb().run(sql.raw(buildCreateSql()))
    for (let n = 0; n < 120; n++) {
      await getDb().run(
        sql`INSERT INTO search_index(id, entity_type, parent_id, title, body) VALUES (${idAt(5_000 + n)}, 'chat', null, ${`rocket ${n}`}, '')`,
      )
    }
    const first = (await callTool(testDeps(), 'search', { query: 'rocket' })).data as Page
    expect(first.items).toHaveLength(50)
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = (await callTool(testDeps(), 'search', { query: 'rocket', limit: 200, cursor })).data as Page
      seen.push(...page.items.map((item) => item.id as string))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toHaveLength(120)
    expect(new Set(seen).size).toBe(120)
  })

  it('list_chats pages through more than 50 chats once each', async () => {
    await getDb()
      .insert(chatThreadsTable)
      .values(Array.from({ length: 70 }, (_, n) => ({ id: idAt(6_000 + n), title: `c${n}` })))
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = (await callTool(testDeps(), 'list_chats', { cursor })).data as Page
      seen.push(...page.items.map((item) => item.id as string))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toHaveLength(72)
    expect(new Set(seen).size).toBe(72)
  })
})
