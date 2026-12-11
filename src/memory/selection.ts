/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The synced choice names a provider by its saved address, because connection rows are local to each device.
 * The prefix keeps an address from ever reading as the Built-in sentinel.
 */
export const memoryProviderForUrl = (url: string): string => `mcp:${url}`

/** Drops one slash at the end of the path; a slash inside a query or fragment is part of the address. */
const withoutPathSlash = (address: string) => address.replace(/^([^?#]*?)\/?([?#]|$)/, '$1$2')

/**
 * Whether two saved addresses name the same connection: equal once one trailing slash on the path is dropped,
 * the rule the add-connection form uses to reuse a connection.
 */
export const sameMemoryAddress = (a: string, b: string): boolean => withoutPathSlash(a) === withoutPathSlash(b)

/** Whether the synced choice picks Built-in (no `url`) or the provider saved at `url`. */
export const isSelectedMemoryProvider = (selection: string, url?: string): boolean =>
  url === undefined ? selection === 'builtin' : sameMemoryAddress(selection, memoryProviderForUrl(url))

type MemoryConnection = { id: string; createdAt: string | null; enabled: boolean; connected: boolean }

type SavedConnection = { id: string; url: string; createdAt: string | null; enabled: number | null }

/**
 * Saved connection rows in the shape `pickMemoryConnection` ranks, so the picker and the chat rank the same input.
 * Only `enabled = 1` counts as enabled. A row counts as connected only while a live client dialed its saved URL
 * exactly, because the execution recheck rejects a client dialed at any other spelling of the address.
 */
export const toMemoryConnections = <T extends SavedConnection>(
  rows: readonly T[],
  liveClients: readonly { id: string; url: string }[],
): (Omit<T, 'enabled' | 'connected'> & { enabled: boolean; connected: boolean })[] =>
  rows.map((row) => ({
    ...row,
    enabled: row.enabled === 1,
    connected: liveClients.some((live) => live.id === row.id && live.url === row.url),
  }))

/**
 * The one connection that serves an address when a device holds several: the oldest enabled and connected one,
 * otherwise the oldest. The id breaks ties so the picker and the chat always agree.
 */
export const pickMemoryConnection = <T extends MemoryConnection>(connections: readonly T[]): T | undefined => {
  // Not `toSorted`: the iOS 15 web view lacks it.
  const oldestFirst = [...connections].sort(
    (a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id),
  )
  return oldestFirst.find(({ enabled, connected }) => enabled && connected) ?? oldestFirst[0]
}
