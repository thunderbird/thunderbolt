/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The Embedded Surface Protocol (ESP) wire format — the transport-agnostic
 * contract between Thunderbolt and a visible web surface (a Mini App, an
 * artifact, or a desktop browser page).
 *
 * This module is the **wire half** only: envelope, handshake, capabilities,
 * error codes, deadlines and size bounds. It knows nothing about windows,
 * origins or webviews — each transport profile authenticates its peer *before*
 * a payload reaches anything here — and nothing about request correlation,
 * which lives with the host connection in `src/components/embedded/`.
 *
 * It replaces the Mini App bridge's own envelope (`mini-app-protocol.ts`) and
 * the artifact harness's nonce-stamped messages as those surfaces migrate. The
 * spec is the Embedded Surface Protocol project in Linear; the rules this file
 * inherits from the Mini App protocol are deliberate and earned:
 *
 *  - **Bounds clamp, they don't reject.** Free text goes through
 *    {@link clampedString}; collections parse per element ({@link parseEach});
 *    an over-limit structured value is withheld with a reason
 *    ({@link boundStructuredValue}) rather than dropping its message.
 *  - **Unknown capability keys are ignored**, and a malformed capability reads
 *    as unsupported, so a capability can ship on one side before the other
 *    without a wire bump.
 *  - **Compatibility is a set of versions**, not a comparison against one
 *    current integer. See {@link espSupportedProtocolVersions}.
 *
 * **Frontend and guest code only — the backend must not import this.** It
 * imports `zod` at runtime, and the backend's Docker image installs only
 * `backend/node_modules`, so a backend import fails at boot (see
 * `shared/mini-app-registry.ts`). `shared/mini-app-protocol.ts` makes the same
 * trade for the same reason: both ends of this wire are browser documents.
 */

import { z } from 'zod'

import { clampedString } from './lib/clamped-string'
import { isRecord } from './lib/is-record'

/**
 * Discriminator stamped on every message in both directions. `postMessage` is a
 * shared bus — dev tools, HMR and the page's own libraries post to it too — so
 * a payload without this marker is ignored before any parsing.
 */
export const espProtocolMarker = 'thunderbolt-embedded-surface'

/**
 * The wire version this build speaks when it starts a conversation.
 *
 * Bump only for a breaking wire or semantic change. Adding an optional method,
 * field, capability or surface extension is additive and does not bump it.
 */
export const espProtocolVersion = 1

/**
 * Every ESP wire version this host can still speak.
 *
 * A set because Mini Apps are independent customer deployments: a new version
 * is added here and the old one kept for an overlap window, so dropping support
 * is a deliberate line to delete rather than a side effect of a bump.
 */
export const espSupportedProtocolVersions: ReadonlySet<number> = new Set([espProtocolVersion])

/** Methods owned by the RPC core. Extensions add their own names alongside. */
export const espCoreMethods = {
  /** Handshake. Must be the guest's first request in every document session. */
  initialize: 'ui/initialize',
} as const

/**
 * JSON-RPC error codes. `-326xx` are JSON-RPC 2.0's reserved codes, so generic
 * client libraries report them sensibly; `-320xx` are ESP application errors.
 */
export const espErrorCodes = {
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** No compatible wire version exists. The error's `data` lists the host's. */
  unsupportedProtocolVersion: -32000,
  /** The request needs a capability the receiver never declared. */
  capabilityUnavailable: -32001,
  /** The document session changed under the request, or the element it named is gone. */
  staleDocument: -32002,
  /** Host or runtime policy refused the request. */
  actionBlocked: -32003,
} as const

export type EspErrorCode = (typeof espErrorCodes)[keyof typeof espErrorCodes]

/**
 * Host-side deadlines, in milliseconds, per kind of request.
 *
 * Timeout is a local host outcome: a peer that never answered cannot report
 * its own timeout. Every request the host sends uses one of these so a silent
 * guest can never hang a model turn.
 */
export const espDeadlinesMs = {
  handshake: 8_000,
  toolDiscovery: 3_000,
  /**
   * Shorter than a tool call because it sits on the model's critical path: an
   * honest "unavailable" beats a stall that reads as the assistant hanging.
   * Matches the Mini App bridge's `contextRequestTimeoutMs`.
   */
  context: 2_000,
  elementAt: 600,
  dom: 5_000,
  toolCall: 15_000,
} as const

/**
 * Size bounds for untrusted payloads, in characters (or items, where noted).
 *
 * Applied at both ends: guest-side bounds save transport, host-side bounds are
 * authoritative.
 */
export const espLimits = {
  title: 200,
  contextSummary: 20_000,
  /** Serialised `data` or `selection` on a context reply, each. */
  contextPayload: 20_000,
  highlightedText: 20_000,
  runtimeError: 500,
  /** Item count. */
  toolsPerSurface: 64,
  toolDescription: 300,
  toolResult: 100_000,
  /** Item count. */
  domNodesPerSnapshot: 1_000,
  domSnapshot: 100_000,
  /** Error message on any JSON-RPC error, in either direction. */
  errorMessage: 500,
  /**
   * Serialised `data` on an error the guest returns. Not set by the spec: it is
   * diagnostic detail, so it gets a few times the message budget and is
   * dropped, not the error, when it runs over.
   */
  errorData: 2_000,
  /**
   * Item count: guest requests the host will work on at once in one session.
   * Bounds what a misbehaving guest can make the host hold.
   */
  concurrentGuestRequests: 16,
} as const

/**
 * Guest → host notifications the core defines. Every surface that declares the
 * `errors` capability uses the same name, so a host reports a broken page the
 * same way whatever it is showing. A surface may extend the params (an artifact
 * adds a `reason`) but never renames the method.
 */
export const espGuestNotifications = {
  /** "Something threw in here." Fire-and-forget, and only meaningful after `ui/initialize`. */
  runtimeError: 'ui/notifications/error',
} as const

/**
 * `ui/notifications/error` params. The message is clamped to
 * {@link espLimits}`.runtimeError`: a guest reporting a long stack should still
 * get its error shown, cut short.
 */
export const espRuntimeErrorParamsSchema = z.object({
  message: clampedString(espLimits.runtimeError, { min: 1 }),
})

/** JSON-RPC id. Notifications omit it. */
export type EspRequestId = string | number

/** A JSON-RPC error object as it crosses the wire. */
export type EspError = {
  code: number
  message: string
  data?: unknown
}

/** Envelope fields every ESP message carries, in both directions. */
type EspEnvelope = {
  jsonrpc: '2.0'
  protocol: typeof espProtocolMarker
  /**
   * The document session. Absent only on a Mini App's first `ui/initialize`,
   * which its transport authenticates by source and origin instead.
   */
  sessionId?: string
}

export type EspRequest = EspEnvelope & { id: EspRequestId; method: string; params?: unknown }
export type EspNotification = EspEnvelope & { method: string; params?: unknown }
export type EspSuccess = EspEnvelope & { id: EspRequestId; result: unknown }
export type EspFailure = EspEnvelope & { id: EspRequestId; error: EspError }
export type EspMessage = EspRequest | EspNotification | EspSuccess | EspFailure

const requestIdSchema = z.union([z.string().min(1).max(128), z.number().int().safe()])

/**
 * What an inbound payload turned out to be, once its marker matched.
 *
 * `invalid` keeps the id when one could be recovered, and says whether the
 * payload was shaped as a request (it carried `method`) or a reply. The two
 * need opposite handling: a malformed request is answered so the sender learns
 * which request failed, while a malformed reply is never answered — its id is
 * one the *receiver* minted, so an answer would land on the sender's own
 * request with the same number — and instead settles the request it replies to.
 */
export type ClassifiedEspMessage =
  | { kind: 'request'; id: EspRequestId; method: string; params: unknown; sessionId: string | undefined }
  | { kind: 'notification'; method: string; params: unknown; sessionId: string | undefined }
  | { kind: 'success'; id: EspRequestId; result: unknown; sessionId: string | undefined }
  | { kind: 'failure'; id: EspRequestId; error: EspError; sessionId: string | undefined }
  | { kind: 'invalid'; shape: 'request' | 'reply'; id: EspRequestId | null; sessionId: string | undefined }

const envelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  protocol: z.literal(espProtocolMarker),
  sessionId: z.string().min(1).max(128).optional(),
})

const requestSchema = envelopeSchema.extend({
  id: requestIdSchema,
  method: z.string().min(1).max(128),
  params: z.unknown().optional(),
})

const notificationSchema = envelopeSchema.extend({
  method: z.string().min(1).max(128),
  params: z.unknown().optional(),
})

const errorSchema = z.object({
  code: z.number().int(),
  // Clamped, not capped: a guest reporting a failure with a long message must
  // still settle the request rather than leaving it to time out.
  message: clampedString(espLimits.errorMessage),
  data: z.unknown().optional(),
})

const successSchema = envelopeSchema.extend({ id: requestIdSchema, result: z.unknown() })
const failureSchema = envelopeSchema.extend({ id: requestIdSchema, error: errorSchema })

/** Reads an id off a payload whose envelope failed, if it is usable as one. */
const recoverId = (record: Record<string, unknown>): EspRequestId | null => {
  const parsed = requestIdSchema.safeParse(record.id)
  return parsed.success ? parsed.data : null
}

/**
 * Classifies an untrusted, already-authenticated payload.
 *
 * Returns `null` for anything that is not ESP traffic at all (no marker), so
 * the shared message bus costs one property read. Everything carrying the
 * marker gets a classification, including `invalid`, so the caller can decide
 * whether to answer.
 *
 * Shape only: the caller must have authenticated the sender first, and must
 * check the session id and validate `params`/`result` per method.
 */
export const classifyEspMessage = (data: unknown): ClassifiedEspMessage | null => {
  if (!isRecord(data) || data.protocol !== espProtocolMarker) {
    return null
  }
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined
  const hasId = 'id' in data
  const hasResult = 'result' in data
  const hasError = 'error' in data

  // A reply carries exactly one of `result` or `error`, and never `method`.
  if ('method' in data) {
    if (hasResult || hasError) {
      return { kind: 'invalid', shape: 'request', id: recoverId(data), sessionId }
    }
    if (hasId) {
      const parsed = requestSchema.safeParse(data)
      return parsed.success
        ? { kind: 'request', id: parsed.data.id, method: parsed.data.method, params: parsed.data.params, sessionId }
        : { kind: 'invalid', shape: 'request', id: recoverId(data), sessionId }
    }
    const parsed = notificationSchema.safeParse(data)
    return parsed.success
      ? { kind: 'notification', method: parsed.data.method, params: parsed.data.params, sessionId }
      : { kind: 'invalid', shape: 'request', id: null, sessionId }
  }

  if (hasResult === hasError) {
    return { kind: 'invalid', shape: 'reply', id: recoverId(data), sessionId }
  }
  if (hasResult) {
    const parsed = successSchema.safeParse(data)
    return parsed.success
      ? { kind: 'success', id: parsed.data.id, result: parsed.data.result, sessionId }
      : { kind: 'invalid', shape: 'reply', id: recoverId(data), sessionId }
  }
  const parsed = failureSchema.safeParse(data)
  return parsed.success
    ? { kind: 'failure', id: parsed.data.id, error: parsed.data.error, sessionId }
    : { kind: 'invalid', shape: 'reply', id: recoverId(data), sessionId }
}

/** The surface types ESP carries. */
export const espSurfaceKinds = ['mini-app', 'artifact', 'browser'] as const
export type EspSurfaceKind = (typeof espSurfaceKinds)[number]

/** Typed DOM actions a guest may declare. Unknown names are dropped. */
export const espDomActionTypes = ['click', 'fill', 'select', 'check', 'focus', 'press', 'scroll'] as const
export type EspDomActionType = (typeof espDomActionTypes)[number]

/**
 * A capability flag that reads as unsupported unless it is literally `true`.
 *
 * `.catch` rather than a plain optional boolean: a malformed flag from a newer
 * or buggy guest should cost that capability, not the whole handshake.
 */
const capabilityFlag = z.boolean().optional().catch(undefined)

const isDomActionType = (value: string): value is EspDomActionType =>
  (espDomActionTypes as readonly string[]).includes(value)

const domCapabilitySchema = z
  .object({
    snapshot: capabilityFlag,
    // Sliced rather than capped with `.max()`, which would fail the array and
    // cost the guest every action. The slice only bounds the work: a list
    // longer than a few repeats of every known action is junk past that point.
    actions: z
      .array(z.unknown())
      .transform((values) => [
        ...new Set(
          values
            .slice(0, espDomActionTypes.length * 4)
            .filter((value): value is string => typeof value === 'string')
            .filter(isDomActionType),
        ),
      ])
      .optional()
      .catch(undefined),
  })
  .optional()
  .catch(undefined)

/**
 * What a guest declares it can do. Unknown keys are stripped, and a malformed
 * value reads as undeclared — missing always means unsupported.
 */
export const espGuestCapabilitiesSchema = z
  .object({
    context: capabilityFlag,
    tools: capabilityFlag,
    selection: capabilityFlag,
    errors: capabilityFlag,
    dom: domCapabilitySchema,
    auth: capabilityFlag,
  })
  .catch({})
  .default({})

export type EspGuestCapabilities = z.infer<typeof espGuestCapabilitiesSchema>

/** Boolean guest capabilities a host request can depend on. */
export type EspGuestCapabilityFlag = Exclude<keyof EspGuestCapabilities, 'dom'>

/** What the host offers the guest, returned from `ui/initialize`. Missing means unsupported. */
export type EspHostCapabilities = {
  context?: boolean
  tools?: boolean
  dom?: boolean
  chat?: boolean
  auth?: boolean
}

export type EspHostCapabilityFlag = keyof EspHostCapabilities

/** Host state a guest may adapt to. Delivered whole at init, patched afterwards. */
export type EspHostContext = {
  theme: 'light' | 'dark'
  locale: string
  platform: 'web' | 'desktop' | 'ios' | 'android'
}

/**
 * `ui/initialize` params, guest → host.
 *
 * `protocolVersion` is validated as a positive integer here and against the
 * supported set by the connection, so an unsupported version gets a reasoned
 * `unsupportedProtocolVersion` instead of a generic `invalidParams`.
 */
export const espInitializeParamsSchema = z.object({
  protocolVersion: z.number().int().positive(),
  surface: z.enum(espSurfaceKinds),
  name: clampedString(espLimits.title),
  runtime: z
    .object({
      name: clampedString(100),
      version: clampedString(50),
    })
    .optional()
    .catch(undefined),
  capabilities: espGuestCapabilitiesSchema,
})

export type EspInitializeParams = z.infer<typeof espInitializeParamsSchema>

/** `ui/initialize` result, host → guest. */
export type EspInitializeResult = {
  protocolVersion: number
  sessionId: string
  hostName: string
  capabilities: EspHostCapabilities
  hostContext: EspHostContext
}

/**
 * Parses a collection one element at a time, keeping the valid members.
 *
 * One bad member costs that member, not its siblings, and anything past `max`
 * is counted as dropped rather than failing the collection.
 *
 * @returns The valid items (at most `max`) and how many were dropped.
 */
export const parseEach = <T>(
  schema: z.ZodType<T>,
  items: readonly unknown[],
  max: number,
): { items: T[]; dropped: number } => {
  const kept = items.slice(0, max).flatMap((item) => {
    const parsed = schema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
  return { items: kept, dropped: items.length - kept.length }
}

/** A structured value that either fit its budget or was withheld, with the reason. */
export type BoundedValue = { status: 'ok'; value: unknown } | { status: 'withheld'; reason: string }

/**
 * Applies a serialised-size budget to an arbitrary structured value.
 *
 * Arbitrary structure cannot be truncated safely, so an over-limit value is
 * withheld whole and the caller is told why — the model should hear "this was
 * too large", not assume the surface had nothing.
 *
 * The value returned is the JSON round-trip, not the input. `postMessage`
 * delivers by structured clone, which carries a `Map`, `Set`, `ArrayBuffer` or
 * `Blob` that all serialise to `{}` — so a measured-small input could be
 * arbitrarily large. Returning what was measured keeps the budget honest.
 *
 * Never throws: `JSON.stringify` throws on a `BigInt` or a cycle, and this runs
 * on untrusted input.
 */
export const boundStructuredValue = (value: unknown, maxChars: number): BoundedValue => {
  if (value === undefined) {
    return { status: 'ok', value }
  }
  const serialised = (() => {
    try {
      // `undefined` for a bare function or symbol, which has no JSON form either.
      return JSON.stringify(value) ?? null
    } catch {
      return null
    }
  })()
  if (serialised === null) {
    return { status: 'withheld', reason: 'not JSON-serialisable' }
  }
  if (serialised.length > maxChars) {
    return { status: 'withheld', reason: `${serialised.length} characters exceeds the ${maxChars}-character limit` }
  }
  return { status: 'ok', value: JSON.parse(serialised) }
}
