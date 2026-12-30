/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildWebSocketUrl } from '@/agents'
import type { Auth } from '@/auth/elysia-plugin'
import { createWsTokenGuard, resolveWsToken, wsCloseAuthUnavailable } from '@/auth/ws-bearer-auth'
import { getSettings } from '@/config/settings'
import type { QueryableDatabase } from '@/db/client'
import { orgAgent } from '@/db/schema'
import { rpcErrors } from '@/haystack/acp-server'
import { observeAgentUsage } from '@/inference/acp-usage'
import { recordAgentUsage, usageLimitReached } from '@/inference/usage-ledger'
import { overflowsPreConnectQueue, preConnectQueueBytes, relayCloseCode, wsCloseCodes } from '@/proxy/ws'
import { withDeadline } from '@/utils/deadline'
import { BlockedUrlError } from '@/utils/url-validation'
import { isBoundedWsJson } from '@/utils/ws-message'
import { usageLimitRefusal, usageLimitRpcCode } from '@shared/usage-limits'
import { wsBearerSubprotocolPrefix, wsCarrierSubprotocol } from '@shared/ws-bearer'
import { APIError } from 'better-auth'
import { createHmac } from 'crypto'
import { and, eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import type { Logger } from 'pino'
import { z } from 'zod'
import { grantedResourceIds, liveOrgAgentsWhere, loadMemberGroups } from './access'
import {
  dropSocket,
  openProbeSocket,
  orgAgentProbeTimeoutMs,
  resolveTarget,
  waitForOpen,
  type OrgAgentProbeDeps,
} from './agent-probe'
import type { OrgResourceDenial, OrgResourceDenialReason } from './audit'
import { validateOrgUrl } from './url'

/*
 * `WS /v1/org/agents/ws?agent={id}`: how a member talks to an agent an admin registered. The backend
 * checks access, dials the stored URL itself and meters each turn. The routing data Thunderbolt sends
 * the member's device carries this route, not the stored URL; the agent's own name, description and
 * capabilities are passed on as it gives them. See "The org agent route" in
 * docs/internals/architecture/acp-agents.md.
 */

/** An agent id is a UUID; anything far longer is refused before it reaches the audit log. */
const maxAgentIdLength = 255

/** Bun's ServerWebSocket sends a close frame with no status for 1006, which the app may retry. */
const noStatusCloseCode = 1006

/** A frame Elysia left as text because it did not look like JSON. */
const wsTextFrame = z.string()

/** Close code for a frame the route refuses to relay: anything but a single JSON object. */
const protocolErrorCloseCode = 1002

/**
 * A frame that starts a turn: the one the usage limit gates. Matched on the method alone, whatever its id (the ACP
 * SDK takes a null id as a request) or none, so a member at the limit cannot slip a turn past the check.
 */
const promptRequest = z.object({ method: z.literal('session/prompt'), id: z.unknown() })

/** `text` parsed as JSON, or undefined when it is not JSON. */
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * What the usage-limit gate sees in `text`: null for anything but a single JSON object, which is never relayed, since
 * an agent reading newline-delimited JSON could split a batch, several lines or a string into a prompt the gate never
 * saw. Otherwise the object re-serialized on one line, and whether it is a `session/prompt` with which id (undefined
 * when it has none).
 */
const gatedFrame = (text: string) => {
  const frame = parseJson(text)
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
    return null
  }
  const prompt = promptRequest.safeParse(frame)
  return { line: JSON.stringify(frame), isPrompt: prompt.success, promptId: prompt.data?.id }
}

/** The subprotocols the request offers, trimmed. */
const offeredSubprotocols = (request: Request) =>
  request.headers
    .get('sec-websocket-protocol')
    ?.split(',')
    .map((entry) => entry.trim()) ?? []

/**
 * The route's URL for an admin agent, built from the request like the pipeline socket's. `rev` is a
 * truncated HMAC of the stored URL, so the URL the member gets changes when the admin moves the agent,
 * and only then, which makes the app drop that agent's sessions. Keyed with `BETTER_AUTH_SECRET` so a
 * member can't confirm a guess of the agent's address. The route ignores it.
 */
export const orgAgentWsUrl = (request: Request, agentId: string, storedUrl: string) => {
  const rev = createHmac('sha256', getSettings().betterAuthSecret)
    .update(`org-agent-url:${storedUrl}`)
    .digest('base64url')
    .slice(0, 16)
  return buildWebSocketUrl(request, `org/agents/ws?agent=${encodeURIComponent(agentId)}&rev=${rev}`)
}

type OrgAgentSocketState = {
  /** The agent's socket, from the moment it is created. */
  agent: WebSocket | null
  /** Set once the agent is open and the queue is flushed; until then the app's frames wait in `pending`. */
  ready: boolean
  pending: string[]
  pendingBytes: number
  closing: boolean
  guard: ReturnType<typeof createWsTokenGuard> | null
  /** The member, once the token is checked. */
  userId: string | null
  /** The live frames, chained so a prompt held up by its usage-limit lookup is not overtaken by the next frame. */
  forwarding: Promise<void>
  /** The live frames still waiting for their turn in `forwarding`, held to the pre-connect queue's budget. */
  waiting: { pending: { length: number }; pendingBytes: number; exempt: boolean }
}

/** Stashed on `ws.data`, the upgrade context, so the key is prefixed to stay clear of its fields. */
type OrgAgentSocketData = { __orgAgent?: OrgAgentSocketState }

/** The socket's upgrade context, read as the org agent's stash. */
const socketData = (ws: { data: unknown }): OrgAgentSocketData => ws.data as OrgAgentSocketData

/** Stop taking frames, drop the queued ones, and drop the agent's socket, open or still connecting. */
const stopAccepting = (state: OrgAgentSocketState) => {
  state.closing = true
  state.guard?.stop()
  state.pending = []
  state.pendingBytes = 0
  if (state.agent) {
    dropSocket(state.agent)
  }
}

/** Tears down the agent side first, then closes the member's socket with `code` and `reason`. */
const refuse = (
  ws: { close: (code?: number, reason?: string) => void },
  state: OrgAgentSocketState,
  code: number,
  reason: string,
) => {
  stopAccepting(state)
  ws.close(code, reason)
}

type AppSocket = Parameters<typeof refuse>[0] & { send: (data: string) => void }

type AgentAccess = { ok: true; url: string } | { ok: false; reason: OrgResourceDenialReason | null }

export type CreateOrgAgentWsRoutesOptions = {
  auth: Auth
  database: QueryableDatabase
  /** The denial recorder, built once where the routes are built: its budget is a rate limiter. */
  recordDenial: (denial: OrgResourceDenial) => Promise<void>
  /** The DNS lookup, socket factory and deadline of the dial; the save-time probe's by default. */
  deps?: OrgAgentProbeDeps
  logger: Pick<Logger, 'error'>
  /** Whether the member's monthly usage limit is reached; the usage ledger's check by default. */
  usageLimitReached?: (userId: string) => Promise<boolean>
}

/**
 * Mount `WS /org/agents/ws?agent={id}`, for the agents an admin registered.
 *
 * The bearer rides a `thunderbolt.bearer.*` subprotocol, is checked in
 * `open()`, and only `thunderbolt.v1` is echoed. Access is checked once, at open: a live admin agent
 * of the current org, enabled and granted to one of the member's groups. A refusal closes 4003 and is
 * recorded as `org_resource.access_denied`; a lookup that throws closes 1013. Nothing is dialed for a
 * refusal.
 *
 * The backend then dials the stored URL as the save-time probe does: resolved, checked and pinned,
 * with no compression and nothing of the member's. The app's requests reach the agent as text frames,
 * serialized again after Elysia parses them; the agent's replies reach the app byte for byte. A
 * binary frame from the agent closes 1011. Each frame sent to the app goes through the usage observer, and
 * a turn's usage is written for the member and this agent without being awaited. A connection
 * already open is not cut when the grant goes. Every `session/prompt` is checked against the member's monthly
 * usage limit before it reaches the agent: a member at the limit gets a JSON-RPC error instead, and a lookup that
 * throws answers that prompt with an internal error. The socket stays open either way.
 */
export const createOrgAgentWsRoutes = ({
  auth,
  database,
  recordDenial,
  deps = {},
  logger,
  usageLimitReached: limitReached = (userId) => usageLimitReached({ auth, database }, userId),
}: CreateOrgAgentWsRoutesOptions) => {
  const openSocket = deps.openSocket ?? openProbeSocket

  const checkAccess = async (userId: string, agentId: string): Promise<AgentAccess> => {
    if (!agentId || agentId.length > maxAgentIdLength) {
      return { ok: false, reason: null }
    }
    const { adapter } = await auth.$context
    const groups = await loadMemberGroups({ adapter, database }, userId)
    if (!groups) {
      return { ok: false, reason: 'NO_ACCESS' }
    }
    const [agent] = await database
      .select({ url: orgAgent.url, enabled: orgAgent.enabled })
      .from(orgAgent)
      .where(and(eq(orgAgent.id, agentId), liveOrgAgentsWhere('admin')))
    if (!agent?.url) {
      return { ok: false, reason: 'DELETED' }
    }
    if (!agent.enabled) {
      return { ok: false, reason: 'DISABLED' }
    }
    if (!(await grantedResourceIds(database, groups, 'agent')).includes(agentId)) {
      return { ok: false, reason: 'NOT_GRANTED' }
    }
    return { ok: true, url: agent.url }
  }

  /** `checkAccess`, or `'unavailable'` when a lookup throws, logged by its error's class only. */
  const lookUpAccess = async (userId: string, agentId: string) => {
    try {
      return await checkAccess(userId, agentId)
    } catch (error) {
      logError(
        'org_agent_lookup_failed',
        error instanceof Error ? error.name : 'UnknownError',
        'org agent lookup failed',
      )
      return 'unavailable' as const
    }
  }

  /** Every log line of the route: a fixed event and the error's class, never its message, which can carry a URL. */
  const logError = (event: string, errorName: string, message: string) => logger.error({ event, errorName }, message)

  /**
   * Dial the stored URL within the probe's deadline. Null when the app left during the lookup, which
   * dials nothing. The socket is on `state` before it opens, so an app that leaves meanwhile drops it.
   */
  const dial = (url: string, state: OrgAgentSocketState) =>
    withDeadline(deps.timeoutMs ?? orgAgentProbeTimeoutMs, async (signal) => {
      validateOrgUrl(url, { schemes: ['wss'] })
      const target = await resolveTarget(url, deps.dnsLookup, signal)
      if (state.closing) {
        return null
      }
      const socket = openSocket(target.url, { headers: target.headers, tls: target.tls, perMessageDeflate: false })
      state.agent = socket
      await waitForOpen(socket, signal)
      return socket
    })

  /**
   * `dial`, or null once the app has left or been refused. A blocked address, or a stored URL the
   * rules refuse, closes 1011, which the app treats as final; anything else may pass on a retry, 1013.
   */
  const connectAgent = async (ws: Parameters<typeof refuse>[0], url: string, state: OrgAgentSocketState) => {
    try {
      return await dial(url, state)
    } catch (error) {
      logError('org_agent_dial_failed', error instanceof Error ? error.name : 'UnknownError', 'org agent dial failed')
      if (state.closing) {
        return null
      }
      const isRefusedAddress = error instanceof BlockedUrlError || error instanceof APIError
      refuse(
        ws,
        state,
        isRefusedAddress ? wsCloseCodes.internalError : wsCloseAuthUnavailable,
        isRefusedAddress ? 'agent address refused' : 'agent unreachable',
      )
      return null
    }
  }

  /** Record a refusal; a failed write is logged and changes nothing. */
  const recordRefusal = async (denial: OrgResourceDenial) => {
    try {
      await recordDenial(denial)
    } catch (error) {
      logError(
        'org_agent_denial_record_failed',
        error instanceof Error ? error.name : 'UnknownError',
        'org agent refusal not recorded',
      )
    }
  }

  /** Write the usage of a turn result for `userId` on `agentId`; anything else is ignored, and a failure only logged. */
  const meter = async (frame: string, userId: string, agentId: string) => {
    try {
      const usage = observeAgentUsage(frame)
      if (usage) {
        await recordAgentUsage(database, userId, agentId, usage)
      }
    } catch (error) {
      logError(
        'org_agent_usage_record_failed',
        error instanceof Error ? error.name : 'UnknownError',
        'org agent usage not recorded',
      )
    }
  }

  /**
   * Send one of the app's frames to the agent, unless it is a prompt the member's usage limit refuses: that one is
   * answered on the app's socket (unless it has no id to answer) and never reaches the agent. A frame that is not a
   * single JSON object, which ACP clients never send and which could carry a prompt past the check, closes the
   * socket. The live path and the pre-ready queue both go through here.
   */
  const forwardToAgent = async (ws: AppSocket, state: OrgAgentSocketState, text: string, userId: string) => {
    const gated = gatedFrame(text)
    if (!gated) {
      refuse(ws, state, protocolErrorCloseCode, 'only single JSON object frames are relayed')
      return
    }
    if (gated.isPrompt) {
      const error = await usageLimitError(userId)
      if (state.closing) {
        return
      }
      if (error) {
        if (gated.promptId !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: gated.promptId, error }))
        }
        return
      }
    }
    state.agent?.send(gated.line)
  }

  /** The JSON-RPC error that refuses a prompt, or null to let it through. A lookup that throws fails closed. */
  const usageLimitError = async (userId: string) => {
    try {
      if (!(await limitReached(userId))) {
        return null
      }
      return { code: usageLimitRpcCode, message: 'Monthly usage limit reached', data: usageLimitRefusal }
    } catch (error) {
      logError(
        'org_agent_usage_limit_lookup_failed',
        error instanceof Error ? error.name : 'UnknownError',
        'org agent usage limit lookup failed',
      )
      return { code: rpcErrors.internalError, message: 'Usage limit unavailable' }
    }
  }

  return new Elysia({ name: 'org-agent-ws-routes' }).ws('/org/agents/ws', {
    upgrade({ request, set }) {
      // As in the pipeline route: echo only the carrier, never the bearer subprotocol. Idempotent.
      if (offeredSubprotocols(request).includes(wsCarrierSubprotocol)) {
        set.headers['sec-websocket-protocol'] = wsCarrierSubprotocol
      }
    },
    beforeHandle({ request, set }) {
      // Without the carrier Bun picks the response protocol itself, and it could pick the bearer.
      const offered = offeredSubprotocols(request)
      const offersBearer = offered.some((entry) => entry.startsWith(wsBearerSubprotocolPrefix))
      if (offersBearer && !offered.includes(wsCarrierSubprotocol)) {
        set.status = 400
        return 'A bearer subprotocol needs the carrier subprotocol'
      }
    },
    async open(ws) {
      const { request } = ws.data
      // Attached before the first await: Bun can deliver frames with the upgrade, and `message()` queues them.
      const state: OrgAgentSocketState = {
        agent: null,
        ready: false,
        pending: [],
        pendingBytes: 0,
        closing: false,
        guard: null,
        userId: null,
        forwarding: Promise.resolve(),
        waiting: { pending: { length: 0 }, pendingBytes: 0, exempt: false },
      }
      socketData(ws).__orgAgent = state

      const token = await resolveWsToken(auth, request)
      state.guard = createWsTokenGuard(auth, token, (code, reason) => refuse(ws, state, code, reason))
      const authorization = await state.guard.authorize()
      if (!authorization.ok) {
        if (!state.closing) {
          refuse(ws, state, authorization.closeCode, authorization.closeReason)
        }
        return
      }
      if (state.closing) {
        state.guard.stop()
        return
      }
      const { user } = authorization
      state.userId = user.id
      const agentId = new URL(request.url).searchParams.get('agent') ?? ''

      const access = await lookUpAccess(user.id, agentId)
      if (access === 'unavailable') {
        refuse(ws, state, wsCloseAuthUnavailable, 'unavailable')
        return
      }
      if (!access.ok) {
        refuse(ws, state, wsCloseCodes.forbidden, 'forbidden')
        // After the close, so a slow or failing audit write can't hold the socket open.
        if (access.reason) {
          await recordRefusal({
            actor: { id: user.id, isAnonymous: user.isAnonymous },
            target: { type: 'org_agent', id: agentId },
            reason: access.reason,
          })
        }
        return
      }
      // The app closed, or overflowed the queue, while the checks ran.
      if (state.closing) {
        return
      }

      const agent = await connectAgent(ws, access.url, state)
      if (!agent || state.closing) {
        return
      }

      // Attached in the same tick the open resolved in, so no frame that follows it is missed.
      agent.addEventListener('message', (event: MessageEvent) => {
        if (state.closing) {
          return
        }
        if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data) || event.data instanceof Blob) {
          refuse(ws, state, wsCloseCodes.internalError, 'binary frame')
          return
        }
        const text: string = event.data
        // Bun answers -1 for a frame queued under backpressure, which is delivered and metered, and 0 for one
        // it dropped. A dropped reply would leave the app waiting on its request, so both sockets close.
        // Metered after the send and not awaited, so metering never delays a frame.
        const sent = ws.send(text)
        if (sent === 0 && text.length > 0) {
          refuse(ws, state, wsCloseAuthUnavailable, 'app not reading')
          return
        }
        if (sent !== 0) {
          meter(text, user.id, agentId)
        }
      })
      // The agent's close reason is its own text: it is neither passed on nor logged.
      agent.addEventListener('close', (event: CloseEvent) => {
        if (!state.closing) {
          refuse(ws, state, relayCloseCode(event.code) ?? noStatusCloseCode, '')
        }
      })
      agent.addEventListener('error', () => {
        if (!state.closing) {
          refuse(ws, state, wsCloseCodes.internalError, 'agent error')
        }
      })

      if (!(await state.guard.check()) || state.closing) {
        return
      }
      // Frames that arrive while a queued prompt is checked join the queue, so the order holds.
      while (state.pending.length > 0 && !state.closing) {
        await forwardToAgent(ws, state, state.pending.shift()!, user.id)
      }
      state.pendingBytes = 0
      state.ready = true
    },
    async message(ws, message) {
      const state = socketData(ws).__orgAgent
      if (!state || state.closing) {
        return
      }
      // ACP uses text frames; serializing native binary can expand it beyond the byte budget.
      if (
        message instanceof ArrayBuffer ||
        ArrayBuffer.isView(message) ||
        !isBoundedWsJson(message, state.ready ? undefined : preConnectQueueBytes - state.pendingBytes)
      ) {
        refuse(
          ws,
          state,
          state.ready ? wsCloseCodes.messageTooLarge : wsCloseCodes.queueOverflow,
          'JSON message limit exceeded',
        )
        return
      }
      // Elysia parses text that looks like JSON, so a request is serialized again: the agent always gets a text
      // frame, though not always the app's exact bytes. JSON turns a parsed 1e309 into null.
      const plainText = wsTextFrame.safeParse(message)
      const text = plainText.success ? plainText.data : JSON.stringify(message)
      if (state.ready && state.agent && state.userId) {
        const userId = state.userId
        const { waiting } = state
        // One waiting frame at a time is not charged for bytes, so a large prompt sent next to a cancel does not
        // close a client that keeps up. The queue holds at most one frame of any allowed size plus 256 KiB.
        const size = Buffer.byteLength(text, 'utf-8')
        const exempt = !waiting.exempt && waiting.pendingBytes + size > preConnectQueueBytes
        const bytes = exempt ? 0 : size
        if (overflowsPreConnectQueue(waiting, bytes)) {
          refuse(ws, state, wsCloseCodes.queueOverflow, 'live queue overflow')
          return
        }
        waiting.pending.length += 1
        waiting.pendingBytes += bytes
        waiting.exempt ||= exempt
        state.forwarding = state.forwarding.then(async () => {
          waiting.pending.length -= 1
          waiting.pendingBytes -= bytes
          if (exempt) {
            waiting.exempt = false
          }
          if ((await state.guard?.check()) && !state.closing) {
            await forwardToAgent(ws, state, text, userId)
          }
        })
        await state.forwarding
        return
      }
      const bytes = Buffer.byteLength(text, 'utf-8')
      if (overflowsPreConnectQueue(state, bytes)) {
        refuse(ws, state, wsCloseCodes.queueOverflow, 'pre-connect queue overflow')
        return
      }
      state.pending.push(text)
      state.pendingBytes += bytes
    },
    close(ws) {
      const state = socketData(ws).__orgAgent
      if (state) {
        stopAccepting(state)
      }
    },
  })
}
