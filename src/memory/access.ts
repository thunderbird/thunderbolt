/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, isNull } from 'drizzle-orm'
import { getRemoteMcpServers } from '@/dal/mcp-servers'
import { getSettings } from '@/dal/settings'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getPowerSyncInstance } from '@/db/powersync/sync-state'
import { savedMemoriesDefault } from '@/defaults/settings'
import { getLocalSetting } from '@/stores/local-settings-store'
import { chatThreadsTable, mcpServersTable } from '@/db/tables'
import { getMemoryMcpProvider } from './providers'
import { isSelectedMemoryProvider, pickMemoryConnection, sameMemoryAddress, toMemoryConnections } from './selection'

export type MemoryProviderTarget = { id: string; url: string }

/**
 * The id of the local connection that serves the selected provider address in this request, or undefined when the
 * selection is Built-in or this device has no connection with that address. `liveClients` pairs each connection that
 * has a live client with the address that client dialed, so a client opened before a URL edit does not count.
 * `connectingClients` lists the connections that are still connecting.
 */
export const getSelectedMemoryConnectionId = async (
  db: AnyDrizzleDatabase,
  selection: string,
  liveClients: readonly MemoryProviderTarget[],
  connectingClients: readonly MemoryProviderTarget[] = [],
): Promise<string | undefined> => {
  if (!selection.startsWith('mcp:')) {
    return undefined
  }
  const url = selection.slice('mcp:'.length)
  // The same rows the picker lists, so both rank the same duplicates.
  const servers = await getRemoteMcpServers(db)
  const rows = servers.flatMap((row) => (row.url && sameMemoryAddress(row.url, url) ? [{ ...row, url: row.url }] : []))
  const live = pickMemoryConnection(toMemoryConnections(rows, liveClients))
  if (live?.enabled && live.connected) {
    return live.id
  }
  // The send waits for a connect in flight, so that row can serve this request and an idle older row cannot.
  return pickMemoryConnection(toMemoryConnections(rows, connectingClients))?.id
}

type SyncState = { syncEnabled: boolean; hasSynced: boolean }

const currentSyncState = (): SyncState => ({
  syncEnabled: getLocalSetting('syncEnabled'),
  hasSynced: getPowerSyncInstance()?.currentStatus.hasSynced ?? false,
})

/**
 * Whether the user's consent allows saved memory to be read: sync gate, `memory_enabled`, the provider selection and,
 * for an external provider, its connection row. With sync on, a device must finish its first sync before it uses
 * memory, as for analytics (`shouldCapture`): until then it may not have an 'off' stored on another device.
 */
export const isSavedMemoryEnabled = async (
  db: AnyDrizzleDatabase,
  provider?: MemoryProviderTarget,
  { syncEnabled, hasSynced }: SyncState = currentSyncState(),
): Promise<boolean> => {
  if (syncEnabled && !hasSynced) {
    return false
  }
  const { memoryEnabled, memoryProvider } = await getSettings(db, {
    memory_enabled: savedMemoriesDefault,
    memory_provider: 'builtin',
  })
  if (!memoryEnabled || !isSelectedMemoryProvider(memoryProvider, provider?.url)) {
    return false
  }
  if (!provider) {
    return true
  }
  const server = await db
    .select({ url: mcpServersTable.url })
    .from(mcpServersTable)
    .where(and(eq(mcpServersTable.id, provider.id), eq(mcpServersTable.enabled, 1), isNull(mcpServersTable.deletedAt)))
    .get()
  // A replaced connection cannot lend its consent to a stale transport closure.
  return !!server && server.url === provider.url && !!getMemoryMcpProvider(server.url)
}

/** Saved memory belongs to existing chats with current user consent. */
export const canUseSavedMemory = async (
  db: AnyDrizzleDatabase,
  currentThreadId?: string,
  provider?: MemoryProviderTarget,
  syncState?: SyncState,
): Promise<boolean> => {
  if (!currentThreadId || !(await isSavedMemoryEnabled(db, provider, syncState))) {
    return false
  }
  const thread = await db
    .select({ id: chatThreadsTable.id })
    .from(chatThreadsTable)
    .where(and(eq(chatThreadsTable.id, currentThreadId), isNull(chatThreadsTable.deletedAt)))
    .get()
  return !!thread
}
