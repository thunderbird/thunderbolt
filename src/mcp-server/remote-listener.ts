/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { irohRelayUrl, loadIrohWasm } from '@/acp/iroh/iroh-transport'
import type { IrohConnectionLike, IrohListenerLike, IrohListenerLoader } from '@/acp/iroh/types'
import { getDb } from '@/db/database'
import { mcpIrohAlpn } from '@/lib/mcp-iroh-transport'
import { useMcpRemoteStore } from '@/stores/mcp-remote-store'
import { runAcceptLoop } from './iroh-listener'
import { createIrohServerTransport } from './iroh-server-transport'
import { requestApproval, resetDenyCooldown } from './remote-approvals'
import { createThunderboltMcpServer, type McpAccess } from './server'

const lockName = 'thunderbolt-mcp-remote'

/** Runs `hold` once this tab owns the lock and keeps the lock until it settles. */
export type RequestLock = (signal: AbortSignal, hold: () => Promise<void>) => Promise<void>

/** One tab listens at a time. Without `navigator.locks` there is a single webview, so no lock is needed. */
const webLock: RequestLock = (signal, hold) =>
  navigator.locks ? navigator.locks.request(lockName, { signal }, hold) : hold()

/** Lazy-load the wasm and bind the relay-only listener. The dynamic import keeps the wasm out of the entry chunk. */
const wasmLoader: IrohListenerLoader = async (secretKeyHex, relayUrl) => {
  const wasm = await loadIrohWasm()
  return wasm.IrohListener.create(secretKeyHex, relayUrl, [mcpIrohAlpn])
}

/** Serves one approved connection with a fresh MCP server; resolves when the session closes. */
const serveConnection = (getAccess: () => Promise<McpAccess>) => async (connection: IrohConnectionLike) => {
  const server = createThunderboltMcpServer({ db: getDb(), getAccess })
  server.server.onerror = (error) => console.error('Thunderbolt MCP remote session error', error)
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve()
  })
  await server.connect(createIrohServerTransport(connection))
  await closed
}

const allowlist = {
  has: (nodeId: string) => useMcpRemoteStore.getState().approvedNodes.includes(nodeId),
  add: (nodeId: string) => useMcpRemoteStore.getState().approve(nodeId),
  subscribe: (onChange: () => void) => useMcpRemoteStore.subscribe(onChange),
}

/** Publishes the ticket once the listener is online, unless the listener stopped first. */
const publishTicket = async (
  listener: IrohListenerLike,
  signal: AbortSignal,
  setTicket: (ticket: string | null) => void,
) => {
  try {
    const ticket = await listener.ticket()
    if (!signal.aborted) {
      setTicket(ticket)
    }
  } catch (error) {
    console.error('Thunderbolt MCP remote ticket failed', error)
  }
}

type RemoteListenerOptions = {
  secretKeyHex: string
  getAccess: () => Promise<McpAccess>
  signal: AbortSignal
  requestLock?: RequestLock
  loadListener?: IrohListenerLoader
}

/**
 * Listens for remote MCP peers in this tab until `signal` aborts. Under the tab lock it clears the
 * stale ticket, binds with the persisted secret, publishes the ticket once online, and serves
 * approved peers; the ticket is cleared again on stop. An abort while waiting for the lock resolves quietly.
 */
export const startMcpRemoteListener = async ({
  secretKeyHex,
  getAccess,
  signal,
  requestLock = webLock,
  loadListener = wasmLoader,
}: RemoteListenerOptions): Promise<void> => {
  const listen = async () => {
    const { setTicket } = useMcpRemoteStore.getState()
    setTicket(null)
    resetDenyCooldown()
    try {
      const listener = await loadListener(secretKeyHex, irohRelayUrl())
      void publishTicket(listener, signal, setTicket)
      await runAcceptLoop({ listener, allowlist, requestApproval, serve: serveConnection(getAccess), signal })
    } finally {
      setTicket(null)
    }
  }
  try {
    await requestLock(signal, listen)
  } catch (error) {
    // An abort while still waiting for the lock is a normal stop.
    if (!(error instanceof Error && error.name === 'AbortError')) {
      throw error
    }
  }
}
