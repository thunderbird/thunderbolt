/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

type McpRemoteData = {
  enabled: boolean
  secretKeyHex: string | null
  approvedNodes: string[]
  ticket: string | null
}

type McpRemoteState = McpRemoteData & {
  setEnabled: (enabled: boolean) => void
  approve: (nodeId: string) => void
  revoke: (nodeId: string) => void
  setTicket: (ticket: string | null) => void
  resetKey: () => void
  clear: () => void
}

export const mcpRemoteStorageKey = 'thunderbolt_mcp_remote'
const initialData: McpRemoteData = { enabled: false, secretKeyHex: null, approvedNodes: [], ticket: null }

/** A fresh listener secret: 32 random bytes as 64 hex characters. */
export const generateSecretKeyHex = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** The state another tab last persisted; empty before anything was written. */
const latestPersisted = (): Partial<McpRemoteData> =>
  JSON.parse(localStorage.getItem(mcpRemoteStorageKey) ?? 'null')?.state ?? {}

/** Device-local remote MCP access: on/off, listener secret, approved peer NodeIds and the live ticket. */
export const useMcpRemoteStore = create<McpRemoteState>()(
  persist(
    (set) => {
      // Persist writes the whole snapshot, so every change starts from what another tab last persisted. Otherwise a
      // tab that has not yet received the storage event would undo its revoke, disable or key reset.
      const update = (change: (data: McpRemoteData) => Partial<McpRemoteData>) =>
        set((state) => change({ ...state, ...latestPersisted() }))

      return {
        ...initialData,
        setEnabled: (enabled) =>
          update((data) => ({ ...data, enabled, secretKeyHex: data.secretKeyHex ?? generateSecretKeyHex() })),
        approve: (nodeId) =>
          update((data) => ({
            ...data,
            approvedNodes: data.approvedNodes.includes(nodeId) ? data.approvedNodes : [...data.approvedNodes, nodeId],
          })),
        revoke: (nodeId) =>
          update((data) => ({ ...data, approvedNodes: data.approvedNodes.filter((id) => id !== nodeId) })),
        setTicket: (ticket) => update((data) => ({ ...data, ticket })),
        resetKey: () => update((data) => ({ ...data, secretKeyHex: generateSecretKeyHex(), ticket: null })),
        clear: () => set(initialData),
      }
    },
    {
      name: mcpRemoteStorageKey,
      partialize: ({ enabled, secretKeyHex, approvedNodes, ticket }) => ({
        enabled,
        secretKeyHex,
        approvedNodes,
        ticket,
      }),
      merge: (persisted, current) => ({ ...current, ...initialData, ...(persisted as Partial<McpRemoteData>) }),
    },
  ),
)

const onStorage = (event: StorageEvent) => {
  if (event.storageArea === localStorage && (event.key === mcpRemoteStorageKey || event.key === null)) {
    void useMcpRemoteStore.persist.rehydrate()
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', onStorage)
  import.meta.hot?.dispose(() => window.removeEventListener('storage', onStorage))
}
