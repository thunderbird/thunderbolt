/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { setupTestDatabase, resetTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getSettings, updateSettings } from '@/dal/settings'
import { deleteMcpServer } from '@/dal/mcp-servers'
import { memoryProviderForUrl } from '@/memory/selection'
import { getDb } from '@/db/database'
import { applySchema } from '@/db/apply-schema'
import { BunSQLiteDatabase } from '@/db/bun-sqlite-database'
import { chatThreadsTable, mcpServersTable } from '@/db/tables'
import { canUseSavedMemory, getSelectedMemoryConnectionId, selectBuiltInIfProviderRemoved } from './access'
import { memoryMcpProviders } from './providers'

beforeAll(setupTestDatabase)
beforeEach(resetTestDatabase)
afterAll(teardownTestDatabase)

describe('saved memory access', () => {
  it('denies missing consent, unknown chats, deleted chats, regardless of legacy classification', async () => {
    const db = getDb()
    await db.insert(chatThreadsTable).values([
      { id: 'public', isEncrypted: 0 },
      { id: 'private', isEncrypted: 1 },
      { id: 'unknown', isEncrypted: null },
      { id: 'deleted', isEncrypted: 0, deletedAt: '2026-11-11' },
    ])
    expect(await canUseSavedMemory(db, 'public')).toBe(false)
    await updateSettings(db, { memory_enabled: true })
    expect(await canUseSavedMemory(db, 'public')).toBe(true)
    expect(await canUseSavedMemory(db, 'private')).toBe(true)
    expect(await canUseSavedMemory(db, 'unknown')).toBe(true)
    for (const id of [undefined, '', 'missing', 'deleted']) {
      expect(await canUseSavedMemory(db, id)).toBe(false)
    }
  })

  it('rechecks consent and ignores legacy thread flags after a toolset was prepared', async () => {
    const db = getDb()
    await db.insert(chatThreadsTable).values({ id: 'public', isEncrypted: 0 })
    await updateSettings(db, { memory_enabled: true })
    const allowed = () => canUseSavedMemory(db, 'public')
    expect(await allowed()).toBe(true)
    await db.update(chatThreadsTable).set({ isEncrypted: 1 }).where(eq(chatThreadsTable.id, 'public'))
    expect(await allowed()).toBe(true)
    await db.update(chatThreadsTable).set({ isEncrypted: 0 }).where(eq(chatThreadsTable.id, 'public'))
    expect(await allowed()).toBe(true)
    await updateSettings(db, { memory_enabled: false })
    expect(await allowed()).toBe(false)
  })

  it('defaults only missing selections to Built-in and never falls back from an unavailable connection', async () => {
    const db = getDb()
    const provider = { id: 'memory-connection', url: 'https://mcp.mem0.ai/mcp' }
    await db.insert(chatThreadsTable).values({ id: 'public', isEncrypted: 0 })
    await db.insert(mcpServersTable).values({ ...provider, name: 'Memory', enabled: 1 })
    await updateSettings(db, { memory_enabled: true })
    expect(await canUseSavedMemory(db, 'public')).toBe(true)
    expect(await canUseSavedMemory(db, 'public', provider)).toBe(false)
    await updateSettings(db, { memory_provider: memoryProviderForUrl(provider.url) })
    expect(await canUseSavedMemory(db, 'public')).toBe(false)
    expect(await canUseSavedMemory(db, 'public', provider)).toBe(true)
    for (const patch of [{ enabled: 0 }, { enabled: 1, deletedAt: '2026-11-11' }]) {
      await db.update(mcpServersTable).set(patch).where(eq(mcpServersTable.id, provider.id))
      expect(await canUseSavedMemory(db, 'public', provider)).toBe(false)
      expect(await canUseSavedMemory(db, 'public')).toBe(false)
    }
    for (const selection of ['missing-id', '', `mcp:${provider.id}`]) {
      await updateSettings(db, { memory_provider: selection })
      expect(await canUseSavedMemory(db, 'public')).toBe(false)
      expect(await canUseSavedMemory(db, 'public', provider)).toBe(false)
    }
  })

  it('rejects stale connection endpoints and ordinary MCP servers even when their IDs are selected', async () => {
    const db = getDb()
    const provider = { id: 'memory-connection', url: 'https://mcp.mem0.ai/mcp' }
    await db.insert(chatThreadsTable).values({ id: 'public', isEncrypted: 0 })
    await db.insert(mcpServersTable).values({ ...provider, name: 'Memory', enabled: 1 })
    await updateSettings(db, { memory_enabled: true, memory_provider: memoryProviderForUrl(provider.url) })
    await db
      .update(mcpServersTable)
      .set({ url: 'https://mcp.supermemory.ai/mcp' })
      .where(eq(mcpServersTable.id, provider.id))
    expect(await canUseSavedMemory(db, 'public', provider)).toBe(false)
    const ordinary = { ...provider, url: 'https://calendar.example/mcp' }
    await db.update(mcpServersTable).set({ url: ordinary.url }).where(eq(mcpServersTable.id, provider.id))
    expect(await canUseSavedMemory(db, 'public', ordinary)).toBe(false)
  })

  it('separates imported connection IDs from the Built-in sentinel and rejects raw legacy IDs', async () => {
    const db = getDb()
    const provider = { id: 'builtin', url: 'https://mcp.mem0.ai/mcp' }
    await db.insert(chatThreadsTable).values({ id: 'public', isEncrypted: 0 })
    await db.insert(mcpServersTable).values({ ...provider, name: 'Imported', enabled: 1 })
    await updateSettings(db, { memory_enabled: true, memory_provider: 'builtin' })
    expect(await canUseSavedMemory(db, 'public')).toBe(true)
    expect(await canUseSavedMemory(db, 'public', provider)).toBe(false)
    await updateSettings(db, { memory_provider: memoryProviderForUrl(provider.url) })
    expect(await canUseSavedMemory(db, 'public')).toBe(false)
    expect(await canUseSavedMemory(db, 'public', provider)).toBe(true)
    await updateSettings(db, { memory_provider: 'raw-connection-id' })
    expect(await canUseSavedMemory(db, 'public')).toBe(false)
    expect(await canUseSavedMemory(db, 'public', { ...provider, id: 'raw-connection-id' })).toBe(false)
  })

  it('picks one local connection for the selected address and none when this device lacks it', async () => {
    const db = getDb()
    const url = 'https://api.hindsight.vectorize.io/mcp/work-notes/'
    await db.insert(mcpServersTable).values([
      { id: 'newer', name: 'Newer', url, enabled: 1, createdAt: '2026-12-01 11:00:00' },
      { id: 'oldest', name: 'Oldest', url, enabled: 1, createdAt: '2026-12-01 10:00:00' },
      { id: 'removed', name: 'Removed', url, enabled: 1, createdAt: '2026-12-01 09:00:00', deletedAt: '2026-12-01' },
      // The picker lists only remote transports, so the chat must not rank this row either.
      { id: 'local', name: 'Local', url, type: 'stdio', enabled: 1, createdAt: '2026-12-01 07:00:00' },
      { id: 'other-bank', name: 'Other', url: `${url}x/`, enabled: 1, createdAt: '2026-12-01 08:00:00' },
    ])
    const pick = (selection: string, live: string[] = []) =>
      getSelectedMemoryConnectionId(
        db,
        selection,
        live.map((id) => ({ id, url })),
      )
    expect(await pick(memoryProviderForUrl(url))).toBe('oldest')
    expect(await pick(memoryProviderForUrl(url), ['newer', 'removed', 'local'])).toBe('newer')
    expect(await pick(memoryProviderForUrl(url), ['newer', 'oldest'])).toBe('oldest')
    // A client still bound to the address it dialed before an edit is not live for the new one.
    const live = [
      { id: 'oldest', url: `${url}x/` },
      { id: 'newer', url },
    ]
    expect(await getSelectedMemoryConnectionId(db, memoryProviderForUrl(url), live)).toBe('newer')
    expect(await pick(memoryProviderForUrl('https://mcp.mem0.ai/mcp/'), ['newer'])).toBeUndefined()
    expect(await pick('builtin', ['newer'])).toBeUndefined()
  })

  it('uses each device’s local connection for the same synced Supermemory address', async () => {
    const { url } = memoryMcpProviders.find(({ id }) => id === 'supermemory')!
    const selection = memoryProviderForUrl(url)
    const desktop = new BunSQLiteDatabase()
    await desktop.initialize(':memory:')
    try {
      await applySchema(desktop.db)
      const webConnection = { id: 'web-connection', url }
      const desktopConnection = { id: 'desktop-connection', url }
      for (const [db, local, remote] of [
        [getDb(), webConnection, desktopConnection],
        [desktop.db, desktopConnection, webConnection],
      ] as const) {
        await updateSettings(db, { memory_enabled: true, memory_provider: selection })
        await db.insert(chatThreadsTable).values({ id: 'chat' })
        await db.insert(mcpServersTable).values({ ...local, name: 'Supermemory', enabled: 1 })
        expect(await getSelectedMemoryConnectionId(db, selection, [local])).toBe(local.id)
        expect(await canUseSavedMemory(db, 'chat', local)).toBe(true)
        expect(await canUseSavedMemory(db, 'chat', remote)).toBe(false)
      }
    } finally {
      await desktop.close()
    }
  })

  it('matches a connection saved with or without the trailing slash of the selected address', async () => {
    const db = getDb()
    await db.insert(mcpServersTable).values({ id: 'mem0', name: 'Mem0', url: 'https://mcp.mem0.ai/mcp', enabled: 1 })
    const live = [{ id: 'mem0', url: 'https://mcp.mem0.ai/mcp' }]
    expect(await getSelectedMemoryConnectionId(db, 'mcp:https://mcp.mem0.ai/mcp/', live)).toBe('mem0')
    expect(await getSelectedMemoryConnectionId(db, 'mcp:https://mcp.mem0.ai/other/', live)).toBeUndefined()

    await updateSettings(db, { memory_enabled: true, memory_provider: 'mcp:https://mcp.mem0.ai/mcp/' })
    await db.insert(chatThreadsTable).values({ id: 'slash-thread', isEncrypted: 0 })
    expect(await canUseSavedMemory(db, 'slash-thread', live[0])).toBe(true)
    await updateSettings(db, { memory_provider: 'mcp:https://mcp.mem0.ai/other/' })
    expect(await canUseSavedMemory(db, 'slash-thread', live[0])).toBe(false)
    await updateSettings(db, { memory_provider: 'builtin/' })
    expect(await canUseSavedMemory(db, 'slash-thread')).toBe(false)
  })

  it('does not count a client dialed at another spelling of the address as connected', async () => {
    const db = getDb()
    await db.insert(mcpServersTable).values([
      { id: 'older', name: 'Older', url: 'https://mcp.mem0.ai/mcp/', enabled: 1, createdAt: '2026-12-01 10:00:00' },
      { id: 'newer', name: 'Newer', url: 'https://mcp.mem0.ai/mcp/', enabled: 1, createdAt: '2026-12-01 11:00:00' },
    ])
    // The older client was opened before its row gained the slash.
    const live = [
      { id: 'older', url: 'https://mcp.mem0.ai/mcp' },
      { id: 'newer', url: 'https://mcp.mem0.ai/mcp/' },
    ]
    expect(await getSelectedMemoryConnectionId(db, 'mcp:https://mcp.mem0.ai/mcp/', live)).toBe('newer')
  })

  it('picks a connection that is still connecting over an older one that is not', async () => {
    const db = getDb()
    const url = 'https://mcp.mem0.ai/mcp/'
    await db.insert(mcpServersTable).values([
      { id: 'disabled', name: 'Disabled', url, enabled: 0, createdAt: '2026-12-01 09:00:00' },
      { id: 'idle', name: 'Idle', url, enabled: 1, createdAt: '2026-12-01 10:00:00' },
      { id: 'connecting', name: 'Connecting', url, enabled: 1, createdAt: '2026-12-01 11:00:00' },
      { id: 'connected', name: 'Connected', url, enabled: 1, createdAt: '2026-12-01 12:00:00' },
    ])
    const selection = memoryProviderForUrl(url)
    const connecting = [{ id: 'connecting', url }]
    expect(await getSelectedMemoryConnectionId(db, selection, [], connecting)).toBe('connecting')
    expect(await getSelectedMemoryConnectionId(db, selection, [{ id: 'connected', url }], connecting)).toBe('connected')
    expect(await getSelectedMemoryConnectionId(db, selection, [])).toBe('disabled')
  })

  it('selects Built-in once the last connection to the selected provider is removed', async () => {
    const db = getDb()
    const url = 'https://mcp.mem0.ai/mcp/'
    const selected = async () => (await getSettings(db, { memory_provider: 'builtin' })).memoryProvider
    await db.insert(mcpServersTable).values([
      { id: 'first', name: 'First', url, enabled: 1 },
      { id: 'second', name: 'Second', url: 'https://mcp.mem0.ai/mcp', enabled: 1 },
      { id: 'other', name: 'Other', url: 'https://api.getzep.com/mcp', enabled: 1 },
    ])
    await updateSettings(db, { memory_provider: memoryProviderForUrl(url) })

    await selectBuiltInIfProviderRemoved(db, 'https://api.getzep.com/mcp')
    expect(await selected()).toBe(memoryProviderForUrl(url))
    await deleteMcpServer(db, 'first')
    await selectBuiltInIfProviderRemoved(db, url)
    expect(await selected()).toBe(memoryProviderForUrl(url))
    await deleteMcpServer(db, 'second')
    await selectBuiltInIfProviderRemoved(db, 'https://mcp.mem0.ai/mcp')
    expect(await selected()).toBe('builtin')
  })
})
