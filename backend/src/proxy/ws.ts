/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/elysia-plugin'
import { createWsSessionGuard } from '@/auth/ws-bearer-auth'
import { observeAgentUsage, type AgentUsage } from '@/inference/acp-usage'
import { isPrivateAddress } from '@/utils/url-validation'
import { isBoundedWsJson } from '@/utils/ws-message'
import { wsCarrierSubprotocol } from '@shared/ws-bearer'
import { Elysia, type AnyElysia } from 'elysia'
import { noopObservability, type ObservabilityRecorder, type ProxyErrorType } from './observability'

const targetPrefix = 'tbproxy.target.'

export const preConnectQueueBytes = 256 * 1024
const queueMessages = 64

/** Close codes used by the relay. */
export const wsCloseCodes = {
  /** Parsed JSON exceeded the serialization depth or work budget. */
  messageTooLarge: 1009,
  /** Internal upstream error or upstream connection failed unexpectedly. */
  internalError: 1011,
  /** Subprotocol parsing/encoding error or non-wss target. */
  invalidSubprotocol: 4002,
  /** The target guard refused the user this target. The client treats 4003 as final. A target
   *  other than `wss://` never gets this far: the upgrade answers it with a 400. */
  forbidden: 4003,
  /** Pre-connect message queue exceeded byte or message budget. */
  queueOverflow: 4008,
} as const

/** Map a downstream-observed close code to a categorical proxy error.
 *  Returns undefined for benign closes (1000 / 1001) and upstream-propagated
 *  codes the proxy can't safely categorise — these emit without `error_type`,
 *  the same way HTTP 2xx/3xx responses do on the routes path. */
export const classifyWsCloseCode = (code: number): ProxyErrorType | undefined => {
  if (code === wsCloseCodes.invalidSubprotocol) {
    return 'invalid_target'
  }
  if (code === wsCloseCodes.forbidden) {
    return 'auth_reject'
  }
  if (code === wsCloseCodes.queueOverflow || code === wsCloseCodes.messageTooLarge) {
    return 'cap_exceeded'
  }
  // Also a target guard that threw: the relay can't tell that close from an upstream failure.
  if (code === wsCloseCodes.internalError) {
    return 'upstream_5xx'
  }
  return undefined
}

export type ParsedSubprotocol =
  | { ok: true; target: string; callerProtocols: string[] }
  | { ok: false; reason: 'missing' | 'duplicate' | 'malformed' }

/** Decode a `tbproxy.target.<base64url>` entry to its raw target URL.
 *  Returns null if the payload is empty or not valid base64url. */
const decodeTargetEntry = (entry: string): string | null => {
  const encoded = entry.slice(targetPrefix.length)
  try {
    const decoded = Buffer.from(encoded, 'base64url').toString('utf-8')
    return decoded || null
  } catch {
    return null
  }
}

/** Parse the inbound `Sec-WebSocket-Protocol` header looking for the target marker. */
export const parseTargetSubprotocol = (header: string | null): ParsedSubprotocol => {
  if (!header) {
    return { ok: false, reason: 'missing' }
  }
  const protocols = header
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  const targets = protocols.filter((p) => p.startsWith(targetPrefix))
  if (targets.length === 0) {
    return { ok: false, reason: 'missing' }
  }
  if (targets.length > 1) {
    return { ok: false, reason: 'duplicate' }
  }
  const target = decodeTargetEntry(targets[0])
  if (!target) {
    return { ok: false, reason: 'malformed' }
  }
  // Strip *all* tbproxy.* entries — the namespace is reserved for proxy control.
  // Also strip `thunderbolt.*` (carrier `thunderbolt.v1` and bearer
  // `thunderbolt.bearer.<token>`) — these are server-side auth plumbing and
  // must never leak to the upstream handshake.
  const callerProtocols = protocols.filter((p) => !p.startsWith('tbproxy.') && !p.startsWith('thunderbolt.'))
  return {
    ok: true,
    target,
    callerProtocols,
  }
}

export type ValidatedTarget =
  | { ok: true; target: URL }
  | { ok: false; reason: 'invalid-url' | 'wss-only' | 'private-host' }

/** Best-effort URL parse. Returns null instead of throwing. */
const tryParseUrl = (raw: string): URL | null => {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/** Validate the decoded target URL. Hostname-only SSRF — DNS rebinding gap is documented. */
export const validateWsTarget = (raw: string): ValidatedTarget => {
  const target = tryParseUrl(raw)
  if (!target) {
    return { ok: false, reason: 'invalid-url' }
  }
  if (target.protocol !== 'wss:') {
    return { ok: false, reason: 'wss-only' }
  }
  const hostname = target.hostname.toLowerCase()
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { ok: false, reason: 'private-host' }
  }
  if (isPrivateAddress(hostname)) {
    return { ok: false, reason: 'private-host' }
  }
  return {
    ok: true,
    target,
  }
}

/** Per-connection state attached to ws.data. */
type RelayState = {
  upstream: WebSocket | null
  upstreamReady: boolean
  /** Messages received from the downstream client before the upstream opened, auth included. */
  pending: Array<string | ArrayBuffer | Uint8Array>
  pendingBytes: number
  closing: boolean
  guard: ReturnType<typeof createWsSessionGuard> | null
}

/** Whether one more frame of `bytes` would push a pre-connect queue past its message or byte cap
 *  (shared with the Haystack route, which queues frames while its bearer check runs). */
export const overflowsPreConnectQueue = (queue: { pending: { length: number }; pendingBytes: number }, bytes: number) =>
  queue.pending.length + 1 > queueMessages || queue.pendingBytes + bytes > preConnectQueueBytes

const messageByteLength = (msg: string | ArrayBuffer | Uint8Array): number => {
  if (typeof msg === 'string') {
    return Buffer.byteLength(msg, 'utf-8')
  }
  if (msg instanceof Uint8Array) {
    return msg.byteLength
  }
  return msg.byteLength
}

const sharedEncoder = new TextEncoder()

/**
 * Decides whether a signed-in user may dial a target, once per connect. An allowed target that is an
 * admin agent carries its `agentId`, and only then are the agent's turn results metered. A refusal
 * closes with `forbidden` and then runs `onRefused` (an audit write, say); its failure is logged and
 * changes nothing. A guard that throws closes with `internalError`. Either way nothing is dialled.
 */
export type RelayTargetGuard = (
  userId: string,
  targetUrl: string,
) => Promise<{ allowed: true; agentId?: string } | { allowed: false; onRefused: () => Promise<void> }>

/** Writes the usage of one admin agent turn. Injected so the relay never touches the database. */
export type RelayUsageRecorder = (userId: string, agentId: string, usage: AgentUsage) => Promise<void>

export type WsConnectArgs = { targetUrl: string; callerProtocols: string[] }

/** Per-connection state stashed on `ws.data`. Elysia's WS context type doesn't
 *  surface these fields, so we keep one cast site here and consume via a typed
 *  accessor below. */
type WsExtras = {
  user?: { id?: string }
  headers?: Record<string, string | undefined> | Headers
  connectArgs?: WsConnectArgs
  relay?: RelayState
  observe?: () => void
  recordClose?: (code: number) => void
  /** The first reason the relay itself closed the client with; see `closeForRelayReason`. */
  closeDiagnostic?: string
}

const wsExtras = (ws: { data: unknown }): WsExtras => ws.data as WsExtras

/** Re-derive connect args from the inbound headers when the beforeHandle cache is missing. */
const deriveConnectArgs = (extras: WsExtras): WsConnectArgs | null => {
  const headers = extras.headers
  const subprotocolHeader =
    headers instanceof Headers ? headers.get('sec-websocket-protocol') : (headers?.['sec-websocket-protocol'] ?? null)
  const parsed = parseTargetSubprotocol(subprotocolHeader)
  if (!parsed.ok) {
    return null
  }
  const validated = validateWsTarget(parsed.target)
  if (!validated.ok) {
    return null
  }
  return { targetUrl: validated.target.toString(), callerProtocols: parsed.callerProtocols }
}

/**
 * The code to relay for a close seen on the other side, or undefined to close with no status.
 * Only 1000-1003, 1007-1014 and 3000-4999 may be sent (RFC 6455 §7.4); Bun's WebSocket throws on
 * the rest. A clean close without a status (1005) relays as 1000, a deliberate end. A dropped or
 * failed connection relays with no status, which the browser reads as 1005 and may retry.
 */
export const relayCloseCode = (code: number): number | undefined => {
  if ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999)) {
    return code
  }
  return code === 1005 || code === 0 ? 1000 : undefined
}

/** Bun's ServerWebSocket sends 1000 for `close()` with no code, but a status-less frame for 1006. */
const downstreamNoStatusCloseCode = 1006

/** Close `ws`; without a code a client WebSocket sends a close frame that carries no status. */
const safeWsClose = (ws: { close: (code?: number, reason?: string) => void }, code?: number, reason?: string) => {
  try {
    if (code === undefined) {
      // A reason without a code makes the client send 1000.
      ws.close()
      return
    }
    ws.close(code, reason)
  } catch {
    // already closed
  }
}

type DownstreamSocket = { data: unknown; close: (code?: number, reason?: string) => void }

/**
 * Close the client for a reason the relay decided, which `proxy_ws_relay` logs as `error`. Pass a fixed string,
 * never text a peer wrote or an exception message.
 */
const closeForRelayReason = (ws: DownstreamSocket, code: number, reason: string) => {
  wsExtras(ws).closeDiagnostic ??= reason
  safeWsClose(ws, code, reason)
}

/** Open the upstream WebSocket. Returns null and closes downstream on failure. */
const openUpstream = (
  wsFactory: (url: string, protocols?: string[]) => WebSocket,
  targetUrl: string,
  callerProtocols: string[],
  downstream: DownstreamSocket,
): WebSocket | null => {
  try {
    return wsFactory(targetUrl, callerProtocols)
  } catch {
    closeForRelayReason(downstream, wsCloseCodes.internalError, 'upstream connect failed')
    return null
  }
}

/**
 * Run the target guard: the allowed decision, or null once refused. Fails closed: a guard that throws
 * refuses with `internalError`. A refusal closes before `onRefused` runs, so a slow or failing audit
 * write can't hold the socket open.
 */
const passesTargetGuard = async (
  guard: RelayTargetGuard,
  userId: string,
  targetUrl: string,
  refuse: (code: number, reason: string) => void,
): Promise<{ agentId?: string } | null> => {
  try {
    const decision = await guard(userId, targetUrl)
    if (decision.allowed) {
      return decision
    }
    refuse(wsCloseCodes.forbidden, 'forbidden')
    await decision.onRefused().catch((error: unknown) => console.error('Relay refusal record failed', error))
    return null
  } catch (error) {
    console.error('Relay target check failed', error)
    refuse(wsCloseCodes.internalError, 'unavailable')
    return null
  }
}

/** Build the relay routes plugin. The websocket factory is injected so tests
 *  can stub the upstream connection.
 *
 *  Auth: browsers can't attach `Authorization` headers or cross-site cookies
 *  to `new WebSocket()`. We carry the same signed bearer token the REST channel
 *  uses as a `Sec-WebSocket-Protocol: thunderbolt.bearer.<token>` entry and
 *  validate it inside `open(ws)` (not `beforeHandle` — Elysia/Bun invokes
 *  `beforeHandle` more than once per upgrade in some paths) via the identical
 *  Better Auth path (HMAC signature + DB session lookup). Anonymous users are
 *  rejected. The carrier `thunderbolt.v1` is echoed in `upgrade(...)`
 *  (idempotent header set); the bearer entry is never echoed so it doesn't land
 *  on `WebSocket.protocol` or in proxy logs. */
export const createUniversalProxyWsRoutes = (options: {
  /** Better Auth instance used to validate the bearer subprotocol. */
  auth: Auth
  /** Override the WebSocket constructor used to open the upstream connection.
   *  Defaults to `globalThis.WebSocket`. Tests inject an in-process stub. */
  wsFactory?: (url: string, protocols?: string[]) => WebSocket
  rateLimit?: AnyElysia
  observability?: ObservabilityRecorder
  /** Checked once per connect, after auth and before the dial. */
  targetGuard?: RelayTargetGuard
  /** Called, not awaited, for each delivered turn result of an agent the guard named. */
  recordAgentUsage?: RelayUsageRecorder
}) => {
  const { auth } = options
  const wsFactory = options.wsFactory ?? ((url, protocols) => new WebSocket(url, protocols))
  const observability = options.observability ?? noopObservability

  const plugin = new Elysia({ name: 'universal-proxy-ws' })
  if (options.rateLimit) {
    plugin.use(options.rateLimit)
  }

  return plugin.ws('/proxy/ws', {
    upgrade({ request, set }) {
      // Echo the carrier subprotocol so strict WS clients (browsers, Bun)
      // accept the upgrade. Idempotent — setting the same response header
      // twice has no observable effect, which keeps us safe if Elysia ever
      // invokes `upgrade()` more than once per attempt. The auth-bearing
      // bearer entry is intentionally NOT echoed: keeping it off the
      // response header means it never lands on `WebSocket.protocol` (page
      // JS) or in proxy response logs.
      const subprotocolHeader = request.headers.get('sec-websocket-protocol')
      const offered = subprotocolHeader?.split(',').map((entry) => entry.trim()) ?? []
      if (offered.includes(wsCarrierSubprotocol)) {
        set.headers['sec-websocket-protocol'] = wsCarrierSubprotocol
        return
      }
      // Fall back to the first non-thunderbolt/tbproxy caller protocol so
      // legacy clients that don't advertise the carrier still complete the
      // handshake. This branch is retained for compatibility with the
      // pre-bearer transport and the e2e tests that exercise it.
      const chosen = offered.find((p) => !p.startsWith('thunderbolt.') && !p.startsWith('tbproxy.'))
      if (chosen) {
        set.headers['sec-websocket-protocol'] = chosen
      }
    },
    beforeHandle({ request, set }) {
      // Sync, idempotent target validations only. The (stateless) bearer is
      // validated in `open()` instead, because Elysia/Bun can invoke
      // beforeHandle more than once per upgrade.
      const subprotocolHeader = request.headers.get('sec-websocket-protocol')
      const parsed = parseTargetSubprotocol(subprotocolHeader)
      if (!parsed.ok) {
        set.status = 400
        return `Invalid Sec-WebSocket-Protocol: ${parsed.reason}`
      }
      const validated = validateWsTarget(parsed.target)
      if (!validated.ok) {
        set.status = 400
        return `Invalid target URL: ${validated.reason}`
      }
    },
    async open(ws) {
      const startedAt = performance.now()
      const extras = wsExtras(ws)
      const requestId = crypto.randomUUID()
      let observedCloseCode: number | null = null
      extras.recordClose = (code) => {
        observedCloseCode = code
      }

      // Attached before the bearer check awaits: Bun can deliver frames together with the upgrade,
      // and `message()` must queue them rather than find no relay and drop them.
      const state: RelayState = {
        upstream: null,
        upstreamReady: false,
        pending: [],
        pendingBytes: 0,
        closing: false,
        guard: null,
      }
      extras.relay = state
      const refuse = (code: number, reason: string) => {
        state.closing = true
        state.guard?.stop()
        state.pending = []
        state.pendingBytes = 0
        if (state.upstream) {
          safeWsClose(state.upstream)
        }
        closeForRelayReason(ws, code, reason)
      }

      // Validate the bearer on open, then recheck the live session. The bearer rides
      // a `thunderbolt.bearer.<token>` subprotocol entry (browsers can't set
      // `Authorization` on `new WebSocket()`); it is verified via the same
      // Better Auth path REST uses (HMAC + DB lookup). Anonymous users are
      // rejected — they must never open a proxy WebSocket.
      const data = ws.data as unknown as { request?: Request }
      const subprotocolHeader = data.request?.headers.get('sec-websocket-protocol') ?? null
      state.guard = createWsSessionGuard(auth, subprotocolHeader, refuse)
      const authorization = await state.guard.authorize()
      if (!authorization.ok) {
        if (!state.closing) {
          refuse(authorization.closeCode, authorization.closeReason)
        }
        return
      }
      const userId = authorization.user.id

      const connectArgs = deriveConnectArgs(extras)
      if (!connectArgs) {
        refuse(wsCloseCodes.invalidSubprotocol, 'invalid')
        return
      }
      const targetUrl = connectArgs.targetUrl

      extras.observe = () => {
        if (observedCloseCode === null) {
          return
        }
        const errorType = classifyWsCloseCode(observedCloseCode)
        // Only the relay's own close reason: a peer writes the others, and the relay logs nothing a peer sends.
        observability.proxyWsRelay({
          method: 'WS',
          target_url: targetUrl,
          close_code: observedCloseCode,
          duration_ms: Math.round(performance.now() - startedAt),
          user_id: userId,
          request_id: requestId,
          ...(errorType ? { error_type: errorType } : {}),
          error: extras.closeDiagnostic,
        })
        observedCloseCode = null
      }

      const refuseUnlessClosed = (code: number, reason: string) => {
        if (!state.closing) {
          refuse(code, reason)
        }
      }
      const access = options.targetGuard
        ? await passesTargetGuard(options.targetGuard, userId, targetUrl, refuseUnlessClosed)
        : {}
      if (!access) {
        state.guard.stop()
        extras.observe()
        return
      }

      if (state.closing) {
        // The client closed, or overflowed the queue, while the bearer or target check ran: log it, dial nothing.
        state.guard.stop()
        extras.observe()
        return
      }

      const upstream = openUpstream(wsFactory, targetUrl, connectArgs.callerProtocols, ws)
      if (!upstream) {
        state.guard.stop()
        return
      }
      state.upstream = upstream

      upstream.addEventListener('open', async () => {
        if (state.closing) {
          upstream.close(1000)
          return
        }
        if (!(await state.guard?.check()) || state.closing) {
          return
        }
        state.upstreamReady = true
        for (const msg of state.pending) {
          upstream.send(msg as never)
        }
        state.pending = []
        state.pendingBytes = 0
      })

      upstream.binaryType = 'arraybuffer'
      const { agentId } = access
      const record = options.recordAgentUsage
      upstream.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
        if (state.closing) {
          return
        }
        const frame = event.data
        const binary = frame instanceof ArrayBuffer
        try {
          // A Buffer view, since Elysia's `send` serializes an ArrayBuffer to text. Bun answers 0 for a dropped
          // frame, which is not metered, and -1 for one queued under backpressure.
          if (ws.send(binary ? Buffer.from(frame) : frame) === 0) {
            return
          }
        } catch {
          // downstream gone; nothing to do
          return
        }
        if (binary || !agentId || !record) {
          return
        }
        // After the send and not awaited, so metering never delays a frame. The error is not logged: an agent can
        // write its text.
        const meter = async () => {
          const usage = observeAgentUsage(frame)
          if (usage) {
            await record(userId, agentId, usage)
          }
        }
        meter().catch(() => console.error({ event: 'relay_usage_record_failed' }, 'relay usage not recorded'))
      })

      upstream.addEventListener('close', (event: CloseEvent) => {
        if (state.closing) {
          return
        }
        state.closing = true
        state.guard?.stop()
        safeWsClose(ws, relayCloseCode(event.code) ?? downstreamNoStatusCloseCode, event.reason || '')
      })

      upstream.addEventListener('error', () => {
        if (state.closing) {
          return
        }
        state.closing = true
        state.guard?.stop()
        closeForRelayReason(ws, wsCloseCodes.internalError, 'upstream error')
      })
    },
    async message(ws, message) {
      const state = wsExtras(ws).relay
      if (!state) {
        return
      }
      if (state.closing) {
        return
      }

      if (
        typeof message === 'object' &&
        !isBoundedWsJson(message, state.upstreamReady ? undefined : preConnectQueueBytes - state.pendingBytes)
      ) {
        state.closing = true
        state.pending = []
        state.pendingBytes = 0
        if (state.upstream) {
          safeWsClose(state.upstream, 1000)
        }
        closeForRelayReason(
          ws,
          state.upstreamReady ? wsCloseCodes.messageTooLarge : wsCloseCodes.queueOverflow,
          'JSON message limit exceeded',
        )
        return
      }

      // Coerce Elysia's parsed message back to bytes / string for forwarding.
      // Elysia auto-parses by content-type; we want the raw payload.
      const payload =
        typeof message === 'string' || message instanceof ArrayBuffer || message instanceof Uint8Array
          ? message
          : sharedEncoder.encode(typeof message === 'object' ? JSON.stringify(message) : String(message))

      if (state.upstreamReady && state.upstream) {
        // Only forwarded frames await the session check: the queue below must stay capped while a lookup is
        // slow, and the upstream `open` listener checks the session once before it flushes that queue.
        if (!(await state.guard?.check()) || state.closing) {
          return
        }
        state.upstream.send(payload as never)
        return
      }

      // Queue while upstream is still connecting.
      const bytes = messageByteLength(payload)
      if (overflowsPreConnectQueue(state, bytes)) {
        state.closing = true
        state.guard?.stop()
        if (state.upstream) {
          safeWsClose(state.upstream, 1000)
        }
        closeForRelayReason(ws, wsCloseCodes.queueOverflow, 'pre-connect queue overflow')
        return
      }
      state.pending.push(payload)
      state.pendingBytes += bytes
    },
    close(ws, code, reason) {
      const extras = wsExtras(ws)
      extras.recordClose?.(code)
      extras.observe?.()
      const state = extras.relay
      if (!state) {
        return
      }
      state.closing = true
      state.guard?.stop()
      // A close during the bearer check would otherwise keep the queue alive until auth settles.
      state.pending = []
      state.pendingBytes = 0
      if (state.upstream && state.upstream.readyState === state.upstream.OPEN) {
        safeWsClose(state.upstream, relayCloseCode(code), reason || '')
      } else if (state.upstream && state.upstream.readyState === state.upstream.CONNECTING) {
        // Native WebSocket has no .abort(); .close() during connect is well-defined.
        safeWsClose(state.upstream)
      }
    },
  })
}
