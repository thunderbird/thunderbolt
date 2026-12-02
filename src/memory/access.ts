/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, isNull } from 'drizzle-orm'
import { getSettings } from '@/dal/settings'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { chatThreadsTable, mcpServersTable } from '@/db/tables'
import { getMemoryMcpProvider } from './providers'
import { memoryProviderForUrl, pickMemoryConnection } from './selection'

export type MemoryProviderTarget = { id: string; url: string }

/**
 * The id of the local connection that serves the selected provider address in this request, or undefined when the
 * selection is Built-in or this device has no connection with that address. `liveClients` pairs each connection that
 * has a live client with the address that client dialed, so a client opened before a URL edit does not count.
 */
export const getSelectedMemoryConnectionId = async (
  db: AnyDrizzleDatabase,
  selection: string,
  liveClients: readonly MemoryProviderTarget[],
): Promise<string | undefined> => {
  if (!selection.startsWith('mcp:')) {
    return undefined
  }
  const url = selection.slice('mcp:'.length)
  const rows = await db
    .select({ id: mcpServersTable.id, enabled: mcpServersTable.enabled, createdAt: mcpServersTable.createdAt })
    .from(mcpServersTable)
    .where(and(eq(mcpServersTable.url, url), isNull(mcpServersTable.deletedAt)))
  const connected = (id: string) => liveClients.some((live) => live.id === id && live.url === url)
  return pickMemoryConnection(rows.map((row) => ({ ...row, enabled: row.enabled === 1, connected: connected(row.id) })))
    ?.id
}

/** Saved memory belongs to existing chats with current user consent. */
export const canUseSavedMemory = async (
  db: AnyDrizzleDatabase,
  currentThreadId?: string,
  provider?: MemoryProviderTarget,
): Promise<boolean> => {
  if (!currentThreadId) {
    return false
  }
  const { memoryEnabled, memoryProvider } = await getSettings(db, {
    memory_enabled: false,
    memory_provider: 'builtin',
  })
  if (!memoryEnabled || memoryProvider !== (provider ? memoryProviderForUrl(provider.url) : 'builtin')) {
    return false
  }
  if (provider) {
    const server = await db
      .select({ url: mcpServersTable.url })
      .from(mcpServersTable)
      .where(
        and(eq(mcpServersTable.id, provider.id), eq(mcpServersTable.enabled, 1), isNull(mcpServersTable.deletedAt)),
      )
      .get()
    // A replaced connection cannot lend its consent to a stale transport closure.
    if (!server || server.url !== provider.url || !getMemoryMcpProvider(server.url)) {
      return false
    }
  }
  const thread = await db
    .select({ id: chatThreadsTable.id })
    .from(chatThreadsTable)
    .where(and(eq(chatThreadsTable.id, currentThreadId), isNull(chatThreadsTable.deletedAt)))
    .get()
  return !!thread
}
