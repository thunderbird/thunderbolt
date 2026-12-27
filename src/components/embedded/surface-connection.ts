/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The host half of the Embedded Surface Protocol's RPC core: one connection to
 * one guest document session.
 *
 * It owns everything that must behave identically on every surface — the
 * `ui/initialize` handshake and version negotiation, capability gating, session
 * checks, request correlation and deadlines, method dispatch, error replies and
 * teardown — and nothing that differs between them. What differs is how bytes
 * travel and how the peer is authenticated, and that is the
 * {@link SurfaceTransport}'s job. This module never branches on which surface
 * it is talking to.
 *
 * **Order of checks on every inbound payload:**
 *  1. The transport authenticates the sender (source window, origin, webview
 *     label) and drops anything else before calling `onMessage`.
 *  2. The session id is read straight off the payload, before any schema runs.
 *     A wrong, previous or absent session is ignored.
 *  3. Only then is the envelope classified and the params validated.
 *
 * **Every request settles.** A host request resolves with a result, the
 * guest's error, an invalid result, a local timeout, or `closed` on teardown —
 * never by hanging. A model turn is usually waiting on the other end. The one
 * exception is a transport that throws while sending: that is a host bug (for
 * example params `postMessage` cannot clone), not a guest outcome, so it
 * rejects instead of hiding behind a status.
 */

import type { z } from 'zod'

import {
  boundStructuredValue,
  classifyEspMessage,
  espCoreMethods,
  espDeadlinesMs,
  espErrorCodes,
  espInitializeParamsSchema,
  espLimits,
  espProtocolMarker,
  espSupportedProtocolVersions,
  type ClassifiedEspMessage,
  type EspError,
  type EspErrorCode,
  type EspGuestCapabilityFlag,
  type EspHostCapabilities,
  type EspHostCapabilityFlag,
  type EspHostContext,
  type EspInitializeParams,
  type EspInitializeResult,
  type EspMessage,
  type EspRequestId,
} from '@shared/embedded-surface-protocol'
import { isRecord } from '@shared/lib/is-record'

/** Callbacks a transport delivers to. */
export type SurfaceTransportListener = {
  /** An inbound payload from an already-authenticated sender. Unparsed. */
  onMessage: (data: unknown) => void
  /** The document went away: navigation, reload, unmount or a dead webview. */
  onClose: () => void
}

/**
 * How ESP messages reach one guest document, and how its sender is proven.
 *
 * Implementations (origin iframe, opaque iframe, Tauri webview) MUST drop any
 * payload whose sender fails their trust checks before calling `onMessage`.
 */
export type SurfaceTransport = {
  send: (message: EspMessage) => void
  /** Starts delivery. Returns the unsubscribe. */
  subscribe: (listener: SurfaceTransportListener) => () => void
}

/** How one host request ended. */
export type SurfaceRequestOutcome<T> =
  | { status: 'ok'; result: T }
  /** The guest answered with an error, or the request needed a capability it never declared. */
  | { status: 'error'; error: EspError }
  /** The guest answered, but the result failed the caller's schema. */
  | { status: 'invalid' }
  | { status: 'timeout' }
  /** The connection closed before an answer arrived. */
  | { status: 'closed' }

/** How the handshake ended. */
export type SurfaceHandshakeOutcome =
  | { status: 'ready'; guest: EspInitializeParams }
  | { status: 'timeout' }
  | { status: 'closed' }

/**
 * Thrown by a request handler to answer with a specific ESP error.
 *
 * Anything else a handler throws becomes a generic `internalError`, so no host
 * message or stack trace crosses to the guest by accident.
 */
export class SurfaceRpcError extends Error {
  readonly code: EspErrorCode

  constructor(code: EspErrorCode, message: string) {
    super(message)
    this.name = 'SurfaceRpcError'
    this.code = code
  }
}

/** Passed to every handler. `signal` aborts when the connection closes. */
export type SurfaceHandlerContext = { signal: AbortSignal }

/**
 * A guest → host request handler, with its params validation built in.
 *
 * The host puts no deadline on a handler, and each one holds one of the
 * session's `espLimits.concurrentGuestRequests` slots until it settles. A
 * handler waiting on I/O must therefore bound that wait itself — a timeout of
 * its own, plus `signal` for teardown — or a few stuck calls lock the guest
 * out of every further request for the rest of the session.
 */
export type SurfaceRequestHandler = {
  /** Host capability this method belongs to; the guest gets `capabilityUnavailable` without it. */
  requires?: EspHostCapabilityFlag
  run: (params: unknown, context: SurfaceHandlerContext) => Promise<unknown>
}

/**
 * A guest → host notification handler, with its params validation built in.
 * `run` returns false when the params failed, so the connection can log it
 * under the method it dispatched.
 */
export type SurfaceNotificationHandler = {
  run: (params: unknown) => boolean
}

/**
 * Defines a guest → host request handler. Params failing `paramsSchema` are
 * answered with `invalidParams` without reaching `handle`.
 */
export const defineSurfaceRequest = <P>({
  paramsSchema,
  requires,
  handle,
}: {
  paramsSchema: z.ZodType<P>
  requires?: EspHostCapabilityFlag
  handle: (params: P, context: SurfaceHandlerContext) => unknown
}): SurfaceRequestHandler => ({
  requires,
  run: async (raw, context) => {
    const parsed = paramsSchema.safeParse(raw)
    if (!parsed.success) {
      throw new SurfaceRpcError(espErrorCodes.invalidParams, 'Invalid parameters')
    }
    return handle(parsed.data, context)
  },
})

/**
 * Defines a guest → host notification handler. Notifications cannot be
 * answered, so params failing `paramsSchema` are dropped, and the connection
 * logs it.
 */
export const defineSurfaceNotification = <P>({
  paramsSchema,
  handle,
}: {
  paramsSchema: z.ZodType<P>
  handle: (params: P) => void
}): SurfaceNotificationHandler => ({
  run: (raw) => {
    const parsed = paramsSchema.safeParse(raw)
    if (!parsed.success) {
      return false
    }
    handle(parsed.data)
    return true
  },
})

export type SurfaceConnectionOptions = {
  transport: SurfaceTransport
  /**
   * This document session's id. For transports that inject a bootstrap
   * (artifacts, browser pages) it is the id handed to that bootstrap; for a
   * Mini App it is freshly minted and returned in the `ui/initialize` result.
   */
  sessionId: string
  /**
   * Accept a first `ui/initialize` with no `sessionId`. Only for the Mini App
   * profile, whose transport authenticates that request by source and origin.
   */
  allowSessionlessInitialize?: boolean
  host: {
    name: string
    capabilities: EspHostCapabilities
    context: EspHostContext
  }
  requests?: Readonly<Record<string, SurfaceRequestHandler>>
  notifications?: Readonly<Record<string, SurfaceNotificationHandler>>
}

export type SurfaceRequestOptions<T> = {
  deadlineMs: number
  /** The guest's result is validated against this; failing it settles as `invalid`. */
  resultSchema: z.ZodType<T>
  /** Guest capability the method belongs to. Undeclared settles at once as `capabilityUnavailable`. */
  requires?: EspGuestCapabilityFlag
}

export type SurfaceConnection = {
  readonly sessionId: string
  /** Settles once: the guest initialized, the deadline passed (which also closes), or the connection closed. */
  readonly ready: Promise<SurfaceHandshakeOutcome>
  /** The guest's handshake, or null before it arrives. */
  guest: () => EspInitializeParams | null
  /** Sends a host → guest request. Always settles, unless the transport throws while sending. */
  request: <T>(method: string, params: unknown, options: SurfaceRequestOptions<T>) => Promise<SurfaceRequestOutcome<T>>
  /** Sends a host → guest notification. A no-op before the handshake or after close. */
  notify: (method: string, params?: unknown) => void
  /** Tears down: settles everything outstanding as `closed` and stops listening. Idempotent. */
  close: () => void
  /** Aborts when the connection closes, from either side or by a missed handshake deadline. */
  readonly closed: AbortSignal
}

/** Protocol violations are logged by reason only — never the payload, which may carry secrets. */
const logViolation = (reason: string) => console.warn(`[esp] ${reason}`)

/** `1` and `'1'` are different JSON-RPC ids, so in-flight tracking keys on both type and value. */
const idKey = (id: EspRequestId) => `${typeof id}:${id}`

/** A guest's error with its `data` held to budget: over-budget `data` is dropped, never the error. */
const boundGuestError = ({ data, ...error }: EspError): EspError => {
  const bounded = boundStructuredValue(data, espLimits.errorData)
  return bounded.status === 'ok' && bounded.value !== undefined ? { ...error, data: bounded.value } : error
}

const errorOutcome = (code: EspErrorCode, message: string): SurfaceRequestOutcome<never> => ({
  status: 'error',
  error: { code, message },
})

/**
 * Opens a connection to one guest document session over `transport`.
 *
 * The connection lives exactly as long as the document: when the transport
 * reports a close, or the host calls `close()`, every pending request settles
 * as `closed`. A new document needs a new connection with a new session id.
 */
export const createSurfaceConnection = (options: SurfaceConnectionOptions): SurfaceConnection => {
  const { transport, sessionId, host } = options
  // Maps, not the records themselves: `method` is guest-controlled, and indexing
  // a plain object with it reaches `toString`, `constructor` and friends.
  const requestHandlers = new Map(Object.entries(options.requests ?? {}))
  const notificationHandlers = new Map(Object.entries(options.notifications ?? {}))

  const lifetime = new AbortController()
  const pending = new Map<number, { settle: (outcome: SurfaceRequestOutcome<unknown>) => void }>()
  const inFlightGuestRequests = new Set<string>()
  let nextRequestId = 1
  let guest: EspInitializeParams | null = null

  const { promise: ready, resolve: settleReady } = Promise.withResolvers<SurfaceHandshakeOutcome>()

  const send = (message: EspMessage) => {
    if (!lifetime.signal.aborted) {
      transport.send(message)
    }
  }

  const envelope = { jsonrpc: '2.0', protocol: espProtocolMarker, sessionId } as const

  const reply = (id: EspRequestId, result: unknown) => send({ ...envelope, id, result })

  const replyError = (id: EspRequestId, code: EspErrorCode, message: string, data?: unknown) =>
    send({
      ...envelope,
      id,
      error: { code, message: message.slice(0, espLimits.errorMessage), ...(data === undefined ? {} : { data }) },
    })

  const handleInitialize = (id: EspRequestId, params: unknown) => {
    if (guest) {
      replyError(id, espErrorCodes.invalidRequest, 'Already initialized')
      return
    }
    // Checked before the schema so a guest on a newer wire, whose params may
    // not fit this version's shape, is told the real reason.
    const version = isRecord(params) ? params.protocolVersion : undefined
    if (typeof version === 'number' && !espSupportedProtocolVersions.has(version)) {
      replyError(id, espErrorCodes.unsupportedProtocolVersion, `Unsupported protocol version ${version}`, {
        supportedVersions: [...espSupportedProtocolVersions],
      })
      return
    }
    const parsed = espInitializeParamsSchema.safeParse(params)
    if (!parsed.success) {
      replyError(id, espErrorCodes.invalidParams, 'Invalid parameters')
      return
    }

    const result: EspInitializeResult = {
      protocolVersion: parsed.data.protocolVersion,
      sessionId,
      hostName: host.name,
      capabilities: host.capabilities,
      hostContext: host.context,
    }
    // Replied to before any state commits: if the send throws, the session is
    // still uninitialized with its deadline armed, so `ready` settles as
    // `timeout` rather than waiting forever on a guest that never got its answer.
    reply(id, result)
    guest = parsed.data
    clearTimeout(handshakeTimer)
    settleReady({ status: 'ready', guest: parsed.data })
  }

  /**
   * Runs a handler and turns whatever it does into a reply body. Never
   * rejects, so a handler failure can't be mistaken for a transport failure.
   */
  const runHandler = async (
    handler: SurfaceRequestHandler,
    params: unknown,
  ): Promise<{ result: unknown } | { error: { code: EspErrorCode; message: string } }> => {
    try {
      // `null`, not `undefined`: a reply without a `result` key is malformed.
      return { result: (await handler.run(params, { signal: lifetime.signal })) ?? null }
    } catch (error) {
      if (error instanceof SurfaceRpcError) {
        return { error: { code: error.code, message: error.message } }
      }
      console.error('[esp] request handler failed', error)
      return { error: { code: espErrorCodes.internalError, message: 'Internal error' } }
    }
  }

  // Sending happens outside the handler's try, so a transport failure is
  // reported once, as itself, rather than as a handler failure followed by a
  // second failing send.
  const runGuestRequest = async (id: EspRequestId, handler: SurfaceRequestHandler, params: unknown) => {
    const key = idKey(id)
    inFlightGuestRequests.add(key)
    const outcome = await runHandler(handler, params)
    inFlightGuestRequests.delete(key)
    if ('error' in outcome) {
      replyError(id, outcome.error.code, outcome.error.message)
      return
    }
    reply(id, outcome.result)
  }

  /**
   * Whether `id` names a guest request the host is still working on. Any reply
   * to it now would settle the guest's *original* request, so callers must
   * stay silent instead — including the error replies for a reused id.
   */
  const isOutstandingGuestRequest = (id: EspRequestId) => {
    if (!inFlightGuestRequests.has(idKey(id))) {
      return false
    }
    logViolation('request id reused while still outstanding')
    return true
  }

  const handleRequest = (id: EspRequestId, method: string, params: unknown) => {
    // Checked first, so no branch below (initialize included) can answer it.
    if (isOutstandingGuestRequest(id)) {
      return
    }
    if (method === espCoreMethods.initialize) {
      handleInitialize(id, params)
      return
    }
    if (!guest) {
      replyError(id, espErrorCodes.invalidRequest, 'Not initialized')
      return
    }
    if (inFlightGuestRequests.size >= espLimits.concurrentGuestRequests) {
      replyError(id, espErrorCodes.actionBlocked, 'Too many concurrent requests')
      return
    }
    const handler = requestHandlers.get(method)
    if (!handler) {
      replyError(id, espErrorCodes.methodNotFound, 'Method not found')
      return
    }
    if (handler.requires && host.capabilities[handler.requires] !== true) {
      replyError(id, espErrorCodes.capabilityUnavailable, 'Capability unavailable')
      return
    }
    void runGuestRequest(id, handler, params)
  }

  /**
   * A malformed request is answered so the guest learns which request failed.
   * A malformed reply is never answered: its id is one the host minted, so an
   * error sent back would land on the guest's own request with that number.
   * It settles the host request it was replying to instead.
   */
  const handleInvalid = ({ shape, id }: Extract<ClassifiedEspMessage, { kind: 'invalid' }>) => {
    logViolation(`malformed ${shape}`)
    if (id === null) {
      return
    }
    if (shape === 'reply') {
      // The host only issues numeric ids, so a string id answers nothing.
      if (typeof id === 'number') {
        pending.get(id)?.settle({ status: 'invalid' })
      }
      return
    }
    if (isOutstandingGuestRequest(id)) {
      return
    }
    replyError(id, espErrorCodes.invalidRequest, 'Invalid request')
  }

  /**
   * The session check, run on the raw payload so it costs property reads
   * rather than a schema. A sessionless payload passes only as a candidate for
   * the Mini App profile's first `ui/initialize`.
   */
  const isOwnSession = (data: unknown) => {
    if (!isRecord(data)) {
      return false
    }
    if (data.sessionId === sessionId) {
      return true
    }
    return (
      data.sessionId === undefined &&
      options.allowSessionlessInitialize === true &&
      guest === null &&
      data.method === espCoreMethods.initialize
    )
  }

  /**
   * Dispatches a guest notification. Handlers are isolated like request
   * handlers: a throw is logged, never left to the transport. The log names a
   * method only once it matched a registered handler, so text the guest chose
   * never reaches the log.
   */
  const handleNotification = (method: string, params: unknown) => {
    if (!guest) {
      logViolation('notification before initialize')
      return
    }
    const handler = notificationHandlers.get(method)
    if (!handler) {
      logViolation('unknown notification')
      return
    }
    try {
      if (!handler.run(params)) {
        logViolation(`invalid params on notification ${method}`)
      }
    } catch (error) {
      console.error(`[esp] notification handler failed: ${method}`, error)
    }
  }

  const onMessage = (data: unknown) => {
    if (lifetime.signal.aborted || !isOwnSession(data)) {
      return
    }
    const message = classifyEspMessage(data)
    // A sessionless payload was admitted only as a `ui/initialize`; if it turns
    // out to be anything else, it is ignored rather than answered.
    if (!message || (message.sessionId === undefined && message.kind !== 'request')) {
      return
    }

    switch (message.kind) {
      case 'request':
        handleRequest(message.id, message.method, message.params)
        return
      case 'notification':
        handleNotification(message.method, message.params)
        return
      case 'success':
      case 'failure':
        // The host only issues numeric ids, so a string id answers nothing. A
        // miss is a late or duplicate reply, which is expected and ignored.
        if (typeof message.id !== 'number') {
          return
        }
        pending
          .get(message.id)
          ?.settle(
            message.kind === 'success'
              ? { status: 'ok', result: message.result }
              : { status: 'error', error: boundGuestError(message.error) },
          )
        return
      case 'invalid':
        handleInvalid(message)
        return
    }
  }

  const close = () => {
    if (lifetime.signal.aborted) {
      return
    }
    lifetime.abort()
    unsubscribe?.()
    clearTimeout(handshakeTimer)
    for (const entry of [...pending.values()]) {
      entry.settle({ status: 'closed' })
    }
    settleReady({ status: 'closed' })
  }

  const request = <T>(
    method: string,
    params: unknown,
    { deadlineMs, resultSchema, requires }: SurfaceRequestOptions<T>,
  ): Promise<SurfaceRequestOutcome<T>> => {
    if (lifetime.signal.aborted) {
      return Promise.resolve({ status: 'closed' })
    }
    // Nothing is negotiated before the handshake, so nothing may be used.
    if (!guest) {
      return Promise.resolve(errorOutcome(espErrorCodes.capabilityUnavailable, 'Surface is not initialized'))
    }
    if (requires && guest.capabilities[requires] !== true) {
      return Promise.resolve(errorOutcome(espErrorCodes.capabilityUnavailable, `Guest did not declare ${requires}`))
    }

    return new Promise((resolve) => {
      const id = nextRequestId++
      const timer = setTimeout(() => settle({ status: 'timeout' }), deadlineMs)
      const settle = (outcome: SurfaceRequestOutcome<unknown>) => {
        // Deleted first, so only the first outcome counts and late replies miss.
        if (!pending.delete(id)) {
          return
        }
        clearTimeout(timer)
        if (outcome.status !== 'ok') {
          resolve(outcome)
          return
        }
        const parsed = resultSchema.safeParse(outcome.result)
        resolve(parsed.success ? { status: 'ok', result: parsed.data } : { status: 'invalid' })
      }
      pending.set(id, { settle })
      try {
        send({ ...envelope, id, method, params })
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        throw error
      }
    })
  }

  const notify = (method: string, params?: unknown) => {
    if (guest) {
      send({ ...envelope, method, ...(params === undefined ? {} : { params }) })
    }
  }

  // Declared before subscribing: a transport may report a close synchronously
  // inside `subscribe` (a webview that is already dead), before the handle exists.
  let unsubscribe: (() => void) | null = null

  // A missed deadline ends the session rather than leaving it half-alive: a
  // late `ui/initialize` would otherwise produce a usable connection whose
  // `ready` had already told the host it was dead. Recovery is a new document.
  const handshakeTimer = setTimeout(() => {
    settleReady({ status: 'timeout' })
    close()
  }, espDeadlinesMs.handshake)
  unsubscribe = transport.subscribe({ onMessage, onClose: close })
  // A close during `subscribe` ran before the handle existed, so release it now.
  if (lifetime.signal.aborted) {
    unsubscribe()
  }

  return { sessionId, ready, guest: () => guest, request, notify, close, closed: lifetime.signal }
}
