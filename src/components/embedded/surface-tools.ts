/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'

import { espDeadlinesMs, espErrorCodes } from '@shared/embedded-surface-protocol'
import {
  espToolCallResultSchema,
  espToolMethods,
  espToolsListResultSchema,
  parseEspTools,
  type EspTool,
  type EspToolCallResult,
} from '@shared/embedded-surface-tools'
import {
  defineSurfaceNotification,
  type SurfaceConnection,
  type SurfaceNotificationHandler,
  type SurfaceRequestOutcome,
} from './surface-connection'
import { fenceToolResult } from './tool-fence'

/**
 * Most `list_changed` notifications one document session gets to send. Each
 * costs a `tools/list` round trip, so a guest stuck in a registration loop
 * stops being listened to rather than flooding the host.
 */
export const maxToolListChangesPerSession = 20

export type SurfaceTools = {
  /** Pass to `createSurfaceConnection` so `list_changed` reaches discovery. */
  notifications: Readonly<Record<string, SurfaceNotificationHandler>>
  /** Starts discovery on the connection: once after the handshake, then after each `list_changed`. */
  attach: (connection: SurfaceConnection) => void
  /** The tools from the latest completed discovery. Empty until the first one. */
  tools: () => readonly EspTool[]
  /**
   * Calls a discovered tool. A name not in the current list is refused without reaching the guest.
   * A result comes back already fenced as untrusted guest text, so it is safe to hand to a model as is.
   */
  call: (name: string, args: Record<string, unknown>) => Promise<SurfaceRequestOutcome<EspToolCallResult>>
}

/**
 * Sends `tools/list`, reporting a failed send as no outcome rather than a
 * rejection: discovery runs unattended, so nothing could catch one.
 */
const requestToolList = async (
  connection: SurfaceConnection,
): Promise<SurfaceRequestOutcome<z.infer<typeof espToolsListResultSchema>> | null> => {
  try {
    return await connection.request(
      espToolMethods.list,
      {},
      { deadlineMs: espDeadlinesMs.toolDiscovery, resultSchema: espToolsListResultSchema, requires: 'tools' },
    )
  } catch (error) {
    console.error('[esp] tools/list could not be sent; keeping the previous tool list', error)
    return null
  }
}

/**
 * Host-side tool discovery for one document session.
 *
 * One instance per session, so a new document always starts with an empty
 * list. Discovery runs after the handshake and again after every
 * `notifications/tools/list_changed`. Only the newest discovery may publish,
 * so a slow reply to an older list can never overwrite a newer one. A failed
 * discovery keeps the last good list, except when the connection closed, which
 * empties it: a closed session's tools can never be called.
 *
 * Results are fenced here, in the one place a guest's reply becomes model
 * input; see `tool-fence.ts`. Approval is not this module's concern: the
 * consumer asks the user before `call`, whatever the descriptor's
 * `readOnlyHint` says, as `createMiniAppTools` does.
 *
 * TODO(THU-1436): nothing calls this yet, so it is not exported from the
 * barrel. The Mini App bridge moves onto it from the v3 wire in that ticket,
 * which should export it, and THU-1446 then removes the v3 wire.
 */
export const createSurfaceTools = ({
  appName,
  onChange,
}: {
  appName: string
  onChange?: (tools: readonly EspTool[]) => void
}): SurfaceTools => {
  const state: {
    connection: SurfaceConnection | null
    current: readonly EspTool[]
    /** Bumped by every discovery and every close, so only the newest may publish. */
    generation: number
    listChanges: number
  } = { connection: null, current: [], generation: 0, listChanges: 0 }

  const publish = (tools: readonly EspTool[]) => {
    state.current = tools
    onChange?.(tools)
  }

  const discover = async () => {
    if (!state.connection) {
      return
    }
    const mine = ++state.generation
    const outcome = await requestToolList(state.connection)
    if (!outcome || mine !== state.generation || outcome.status === 'closed') {
      return
    }
    if (outcome.status !== 'ok') {
      console.warn(`[esp] tools/list ended as ${outcome.status}; keeping the previous tool list`)
      return
    }
    const { tools, dropped } = parseEspTools(outcome.result)
    if (dropped > 0) {
      console.warn(`[esp] tools/list: dropped ${dropped} unusable tool descriptor(s)`)
    }
    publish(tools)
  }

  return {
    notifications: {
      [espToolMethods.listChanged]: defineSurfaceNotification({
        paramsSchema: z.unknown(),
        handle: () => {
          if (state.listChanges >= maxToolListChangesPerSession) {
            if (state.listChanges === maxToolListChangesPerSession) {
              state.listChanges += 1
              console.warn(`[esp] ${appName}: ignoring further tools/list_changed; the tool list may be stale`)
            }
            return
          }
          state.listChanges += 1
          void discover()
        },
      }),
    },
    attach: (next) => {
      state.connection = next
      // An idle connection can close with no discovery in flight to notice.
      const clearOnClose = () => {
        state.generation += 1
        publish([])
      }
      if (next.closed.aborted) {
        clearOnClose()
        return
      }
      next.closed.addEventListener('abort', clearOnClose, { once: true })
      const start = async () => {
        const handshake = await next.ready
        // A guest that never declared `tools` has nothing to list, which is not a failure to warn about.
        if (handshake.status === 'ready' && handshake.guest.capabilities.tools === true) {
          await discover()
        }
      }
      void start()
    },
    tools: () => state.current,
    call: async (name, args) => {
      if (!state.connection || !state.current.some((tool) => tool.name === name)) {
        return { status: 'error', error: { code: espErrorCodes.invalidParams, message: `Unknown tool ${name}` } }
      }
      const outcome = await state.connection.request(
        espToolMethods.call,
        { name, arguments: args },
        { deadlineMs: espDeadlinesMs.toolCall, resultSchema: espToolCallResultSchema, requires: 'tools' },
      )
      if (outcome.status !== 'ok') {
        return outcome
      }
      const { content, isError } = outcome.result
      return {
        ...outcome,
        result: { content: fenceToolResult({ appName, toolName: name, content, isError }), isError },
      }
    },
  }
}
