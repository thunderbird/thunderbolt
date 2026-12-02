/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The synced choice names a provider by its saved address, because connection rows are local to each device.
 * The prefix keeps an address from ever reading as the Built-in sentinel.
 */
export const memoryProviderForUrl = (url: string): string => `mcp:${url}`

type MemoryConnection = { id: string; createdAt: string | null; enabled: boolean; connected: boolean }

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
