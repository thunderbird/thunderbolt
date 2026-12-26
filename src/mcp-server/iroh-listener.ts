/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { IrohConnectionLike, IrohListenerLike } from '@/acp/iroh/types'
import type { ApprovalResult } from './remote-approvals'

type AcceptLoopOptions = {
  listener: Pick<IrohListenerLike, 'accept' | 'close'>
  allowlist: {
    has: (nodeId: string) => boolean
    add: (nodeId: string) => void
    subscribe: (onChange: () => void) => () => void
  }
  requestApproval: (nodeId: string, signal: AbortSignal) => Promise<ApprovalResult>
  /** Serves one approved connection; resolves when the session ends. */
  serve: (connection: IrohConnectionLike) => Promise<void>
  signal: AbortSignal
}

/**
 * Accepts peers until `signal` aborts. Approved NodeIds are served, unknown ones go through
 * `requestApproval`, and the rest are closed with a reason the CLI prints. Each connection is
 * handled without awaiting it, so one prompt never blocks other accepts.
 */
export const runAcceptLoop = async ({ listener, allowlist, requestApproval, serve, signal }: AcceptLoopOptions) => {
  const sessions = new Map<string, Set<IrohConnectionLike>>()

  const closeSessions = (reason: string, only?: (nodeId: string) => boolean) => {
    sessions.forEach((connections, nodeId) => {
      if (only && !only(nodeId)) {
        return
      }
      connections.forEach((connection) => connection.close(reason))
    })
  }

  const track = async (nodeId: string, connection: IrohConnectionLike) => {
    const connections = sessions.get(nodeId) ?? new Set()
    sessions.set(nodeId, connections)
    connections.add(connection)
    try {
      await serve(connection)
    } catch (error) {
      console.error('Thunderbolt MCP remote session failed', error)
      connection.close()
    } finally {
      connections.delete(connection)
      if (connections.size === 0) {
        sessions.delete(nodeId)
      }
    }
  }

  const refusals = {
    busy: 'approval already pending in Thunderbolt',
    denied: 'not approved in Thunderbolt',
    turnedOff: 'Thunderbolt MCP remote access turned off',
  } as const

  const handle = async (nodeId: string, connection: IrohConnectionLike) => {
    if (signal.aborted) {
      return connection.close(refusals.turnedOff)
    }
    if (allowlist.has(nodeId)) {
      return track(nodeId, connection)
    }
    const result = await requestApproval(nodeId, signal)
    if (signal.aborted) {
      return connection.close(refusals.turnedOff)
    }
    if (result !== 'allowed') {
      return connection.close(refusals[result])
    }
    allowlist.add(nodeId)
    return track(nodeId, connection)
  }

  const unsubscribe = allowlist.subscribe(() =>
    closeSessions('access revoked in Thunderbolt', (nodeId) => !allowlist.has(nodeId)),
  )

  let stopping: Promise<void> | null = null
  /** Closes every session and the listener once, whether the signal aborted or the loop failed. */
  const stop = () =>
    (stopping ??= (async () => {
      closeSessions(refusals.turnedOff)
      try {
        await listener.close()
      } catch (error) {
        console.error('Thunderbolt MCP remote listener close failed', error)
      }
    })())
  const onAbort = () => void stop()
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) {
    onAbort()
  }

  try {
    while (true) {
      const { remoteNodeId, connection } = await listener.accept()
      handle(remoteNodeId, connection).catch((error: unknown) => {
        console.error('Thunderbolt MCP remote connection failed', error)
        connection.close()
      })
    }
  } catch (error) {
    if (!signal.aborted) {
      throw error
    }
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', onAbort)
    await stop()
  }
}
