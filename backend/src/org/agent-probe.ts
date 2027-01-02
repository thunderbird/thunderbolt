/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { withDeadline } from '@/utils/deadline'
import { BlockedUrlError, type DnsLookup, validateAndPin } from '@/utils/url-validation'
import { type AnyMessage, ClientSideConnection, RequestError, type Stream } from '@agentclientprotocol/sdk'
import { acpClientInfo, acpHandshakeTimeoutMs, acpProtocolVersion } from '@shared/acp-types'
import { supportsWireSkills } from '@shared/agent-core/skills'
import type { AdminErrorCode } from '@shared/admin-api'
import type { OrgAgentCapabilities } from '@shared/org-agents'
import { isRecord } from '@shared/lib/is-record'
import { APIError } from 'better-auth'
import { z } from 'zod'
import { isLocalDevelopmentUrl } from './url'

/** The probe's deadline, from the DNS lookup through `session/new`: the window a member's own handshake allows. */
export const orgAgentProbeTimeoutMs = acpHandshakeTimeoutMs

const maxFrameBytes = 256 * 1024
const maxTotalBytes = 1024 * 1024
const maxFrames = 64
const maxListItems = 100
const maxTextLength = 200

/** Opens the probe's socket. `headers` and `tls` pin a resolved address to the real host name. */
export type OrgAgentSocketFactory = (
  url: string,
  options: { headers: Record<string, string>; tls?: { serverName: string; ca?: string }; perMessageDeflate?: false },
) => WebSocket

export type OrgAgentProbeDeps = { dnsLookup?: DnsLookup; timeoutMs?: number; openSocket?: OrgAgentSocketFactory }

/** Bun's client takes headers and TLS options, which the DOM typing of `WebSocket` doesn't know. */
const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket

/**
 * The probe's socket: the pinned address with the real `Host` and TLS name (see "The save-time probe"
 * in docs/internals/architecture/acp-agents.md, which also names the fallback if a Bun upgrade breaks
 * it). No compression is offered, so the frame budget below counts what arrives, not an inflated copy.
 */
export const openProbeSocket: OrgAgentSocketFactory = (url, options) =>
  new BunWebSocket(url, { ...options, perMessageDeflate: false })

/**
 * Drop the socket at once on a refusal: a close frame alone lets a peer that ignores it keep
 * streaming until Bun's close timeout. A clean end still sends `close(1000)`.
 */
export const dropSocket = (socket: WebSocket) => {
  const bunSocket = socket as WebSocket & { terminate?: () => void }
  if (bunSocket.terminate) {
    bunSocket.terminate()
  } else {
    socket.close(1000)
  }
}

/** A reply that isn't ACP. Never carries the agent's text. */
class NotAcpError extends Error {}

/** The agent couldn't be reached: its name didn't resolve, or its socket failed or closed. */
class UnreachableError extends Error {}

const probeError = (code: AdminErrorCode, message: string) => new APIError('UNPROCESSABLE_ENTITY', { message, code })

const notAcp = () => probeError('ORG_AGENT_NOT_ACP', "The agent's reply isn't ACP.")

/** The address to dial: loopback in development and tests as is, anything else resolved, checked and pinned. */
type DialTarget = { url: string; headers: Record<string, string>; tls: { serverName: string } | undefined }

/**
 * The address to dial for an agent URL. Shared with the org agent route, which dials the same way
 * on every connection. Throws `BlockedUrlError` for a private address, the signal's reason once it
 * aborts, and `UnreachableError` when the name doesn't resolve.
 */
export const resolveTarget = async (
  url: string,
  dnsLookup: DnsLookup | undefined,
  signal: AbortSignal,
): Promise<DialTarget> => {
  if (isLocalDevelopmentUrl(url)) {
    return { url, headers: {}, tls: undefined }
  }
  // A refused or failed lookup is the network's; our own TypeError is not, and keeps its stack.
  const pinned = validateAndPin(url, undefined, dnsLookup).catch((error: unknown) => {
    throw error instanceof BlockedUrlError || error instanceof TypeError ? error : new UnreachableError()
  })
  const [pinnedUrl, , tls] = await raceAbort(pinned, signal)
  // `validateAndPin` sends the bare host name, which drops a non-default port.
  return { url: pinnedUrl, headers: { Host: new URL(url).host }, tls }
}

/** `promise`, or the signal's reason once it aborts, so a slow lookup can't outlive the deadline. */
const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })

/** Resolves when `socket` opens; rejects when it fails or closes first, or `signal` aborts. */
export const waitForOpen = (socket: WebSocket, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new UnreachableError()), { once: true })
    socket.addEventListener('close', () => reject(new UnreachableError()), { once: true })
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

type JsonRpcId = number | string

const isJsonRpcId = (value: unknown): value is JsonRpcId => typeof value === 'number' || typeof value === 'string'

/** A response the SDK can settle: a result, or an error object with a numeric code. */
const isSettlingResponse = (message: Record<string, unknown>) =>
  'result' in message || (isRecord(message.error) && typeof message.error.code === 'number')

/**
 * The socket as an SDK `Stream`, one JSON-RPC message per text frame. The agent's frames are checked
 * before the SDK sees them, because the SDK logs a frame it can't handle: a binary frame, anything over
 * the frame and byte budgets, not JSON, not JSON-RPC, or a response to an id the probe didn't send
 * errors the stream. The agent's own requests and notifications are answered or dropped here, never
 * passed on. A close before the replies errors the stream too, so the SDK's pending calls fail as
 * unreachable.
 */
const socketStream = (socket: WebSocket, signal: AbortSignal): Stream => {
  const pendingIds = new Set<JsonRpcId>()
  let frames = 0
  let totalBytes = 0
  let isDone = false

  const readable = new ReadableStream<AnyMessage>({
    start: (controller) => {
      const finish = (error: unknown) => {
        if (isDone) {
          return
        }
        isDone = true
        controller.error(error)
        dropSocket(socket)
      }

      const answerAgentRequest = (id: JsonRpcId, method: string) => {
        const answer =
          method === 'session/request_permission'
            ? { result: { outcome: { outcome: 'cancelled' } } }
            : { error: { code: -32601, message: 'Method not found' } }
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, ...answer }))
      }

      const handleFrame = (text: string) => {
        const bytes = Buffer.byteLength(text)
        frames += 1
        totalBytes += bytes
        if (bytes > maxFrameBytes || frames > maxFrames || totalBytes > maxTotalBytes) {
          throw new NotAcpError()
        }
        const message: unknown = JSON.parse(text)
        if (!isRecord(message) || message.jsonrpc !== '2.0') {
          throw new NotAcpError()
        }
        if (typeof message.method === 'string') {
          if (isJsonRpcId(message.id)) {
            answerAgentRequest(message.id, message.method)
          }
          return
        }
        if (!isJsonRpcId(message.id) || !pendingIds.has(message.id) || !isSettlingResponse(message)) {
          throw new NotAcpError()
        }
        pendingIds.delete(message.id)
        controller.enqueue(message as AnyMessage)
      }

      socket.addEventListener('message', (event) => {
        if (isDone) {
          return
        }
        try {
          if (typeof event.data !== 'string') {
            throw new NotAcpError()
          }
          handleFrame(event.data)
        } catch (error) {
          // A malformed frame is the agent's; any other error is ours and passes through unchanged.
          finish(error instanceof NotAcpError || error instanceof SyntaxError ? new NotAcpError() : error)
        }
      })
      socket.addEventListener('close', () => finish(new UnreachableError()))
      socket.addEventListener('error', () => finish(new UnreachableError()))
      signal.addEventListener('abort', () => finish(signal.reason), { once: true })
    },
  })

  const writable = new WritableStream<AnyMessage>({
    write: (message) => {
      if ('method' in message && 'id' in message && isJsonRpcId(message.id)) {
        pendingIds.add(message.id)
      }
      socket.send(JSON.stringify(message))
    },
  })

  return { readable, writable }
}

// The stream above answers the agent's requests and drops its notifications, so these never run;
// the SDK only needs a client to construct.
const probeClient = {
  sessionUpdate: async () => {},
  requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
}

const authRequiredCode = RequestError.authRequired().code

/**
 * The probe's failure as the API error to answer with, or null for an error that isn't one the agent
 * or the network caused. Never quotes the URL or the agent's text.
 */
const toProbeError = (error: unknown, signal: AbortSignal) => {
  if (error instanceof APIError) {
    return error
  }
  if (signal.aborted) {
    return probeError('ORG_AGENT_TIMEOUT', `The agent didn't answer within ${orgAgentProbeTimeoutMs / 1000} seconds.`)
  }
  if (error instanceof BlockedUrlError) {
    return new APIError('BAD_REQUEST', {
      message: 'The URL points at a private or internal address.',
      code: 'ORG_URL_BLOCKED',
    })
  }
  if (error instanceof NotAcpError || error instanceof RequestError) {
    return notAcp()
  }
  if (error instanceof UnreachableError) {
    return probeError('ORG_AGENT_UNREACHABLE', "Couldn't reach the agent.")
  }
  return null
}

const handshake = async (url: string, deps: OrgAgentProbeDeps, signal: AbortSignal) => {
  const target = await resolveTarget(url, deps.dnsLookup, signal)
  const socket = (deps.openSocket ?? openProbeSocket)(target.url, {
    headers: target.headers,
    ...(target.tls ? { tls: target.tls } : {}),
  })
  try {
    // Listeners first, so a frame that arrives with the open isn't missed.
    const stream = socketStream(socket, signal)
    await waitForOpen(socket, signal)
    const connection = new ClientSideConnection(() => probeClient, stream)
    const init = await connection.initialize({
      protocolVersion: acpProtocolVersion,
      clientInfo: { ...acpClientInfo },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    const session = await connection.newSession({ cwd: '.', mcpServers: [] }).catch((error: unknown) => {
      if (error instanceof RequestError && error.code === authRequiredCode) {
        throw probeError('ORG_AGENT_AUTH_REQUIRED', 'The agent asks for a sign-in, which org agents do not support.')
      }
      throw error
    })
    const capabilities = toOrgAgentCapabilities(init, session)
    socket.close(1000)
    return capabilities
  } catch (error) {
    dropSocket(socket)
    throw error
  }
}

/**
 * Connect to an ACP agent, run `initialize` and `session/new`, and close. The address is checked and
 * pinned first, except plain `ws` loopback in development and tests. One deadline covers it all.
 * Throws an APIError: `ORG_URL_BLOCKED`, `ORG_AGENT_UNREACHABLE`, `ORG_AGENT_TIMEOUT`,
 * `ORG_AGENT_NOT_ACP` or `ORG_AGENT_AUTH_REQUIRED`. An error that is neither the agent's nor the
 * network's (our own bug) is rethrown as it is, for a 500.
 */
export const probeOrgAgent = (url: string, deps: OrgAgentProbeDeps = {}): Promise<OrgAgentCapabilities> =>
  withDeadline(deps.timeoutMs ?? orgAgentProbeTimeoutMs, async (signal) => {
    try {
      return await handshake(url, deps, signal)
    } catch (error) {
      const apiError = toProbeError(error, signal)
      if (!apiError) {
        // Our own bug, not the agent's answer: rethrown as it is, stack kept, for the error handler to
        // log and answer with a 500.
        throw error
      }
      console.warn('Org agent probe failed', {
        host: new URL(url).host,
        code: (apiError.body as { code?: string } | undefined)?.code,
        error: error instanceof Error ? error.constructor.name : typeof error,
      })
      throw apiError
    }
  })

const text = z
  .string()
  .transform((value) => value.slice(0, maxTextLength))
  .optional()
  .catch(undefined)
const flag = z.boolean().optional().catch(undefined)
const record = <T extends z.ZodRawShape>(shape: T) => z.object(shape).nullish().catch(undefined)

const initializeSchema = z.object({
  protocolVersion: z.number(),
  agentInfo: z
    .object({ name: z.string().transform((value) => value.slice(0, maxTextLength)), title: text, version: text })
    .nullish()
    .catch(null),
  agentCapabilities: record({
    loadSession: flag,
    _meta: z.record(z.string(), z.unknown()).nullish().catch(undefined),
    sessionCapabilities: record({ resume: z.unknown() }),
    promptCapabilities: record({ image: flag, audio: flag, embeddedContext: flag }),
    mcpCapabilities: record({ http: flag, sse: flag }),
  }),
})

const listItem = z.object({ id: z.string(), name: z.string(), description: z.string().nullish() })

/** The valid items of an unknown list, bounded in count and text length. */
const boundedItems = (items: unknown, toItem: (raw: Record<string, unknown>) => unknown) => {
  if (!Array.isArray(items)) {
    return []
  }
  return items
    .flatMap((raw) => {
      const parsed = listItem.safeParse(isRecord(raw) ? toItem(raw) : null)
      if (!parsed.success) {
        return []
      }
      const { id, name, description } = parsed.data
      return [
        {
          id: id.slice(0, maxTextLength),
          name: name.slice(0, maxTextLength),
          ...(description ? { description: description.slice(0, maxTextLength) } : {}),
        },
      ]
    })
    .slice(0, maxListItems)
}

/** The flat options of a select config option in `category`, which may come grouped. */
const configOptionValues = (configOptions: unknown, category: string) => {
  if (!Array.isArray(configOptions)) {
    return []
  }
  const option = configOptions.find((entry) => isRecord(entry) && entry.category === category)
  if (!isRecord(option) || !Array.isArray(option.options)) {
    return []
  }
  return option.options.flatMap((entry: unknown) =>
    isRecord(entry) && Array.isArray(entry.options) ? (entry.options as unknown[]) : [entry],
  )
}

const fromConfigOption = (raw: Record<string, unknown>) => ({ ...raw, id: raw.value })

/**
 * The stored snapshot of what an agent said about itself, parsed leniently: only a numeric
 * `protocolVersion` is required, any other field falls back to its default, and a mode or model
 * without a string id and name is dropped. At most 100 modes and 100 models, strings cut to 200
 * characters.
 */
export const toOrgAgentCapabilities = (init: unknown, session: unknown): OrgAgentCapabilities => {
  const parsed = initializeSchema.safeParse(init)
  if (!parsed.success) {
    throw notAcp()
  }
  const { protocolVersion, agentInfo, agentCapabilities: caps } = parsed.data
  const sessionRecord = isRecord(session) ? session : {}
  const modeState = isRecord(sessionRecord.modes) ? sessionRecord.modes : null
  const modelState = isRecord(sessionRecord.models) ? sessionRecord.models : null
  return {
    protocolVersion,
    agentInfo: agentInfo
      ? {
          name: agentInfo.name,
          ...(agentInfo.title ? { title: agentInfo.title } : {}),
          ...(agentInfo.version ? { version: agentInfo.version } : {}),
        }
      : null,
    loadSession: caps?.loadSession ?? false,
    skills: supportsWireSkills(caps?._meta),
    resume: caps?.sessionCapabilities?.resume != null,
    promptCapabilities: {
      image: caps?.promptCapabilities?.image ?? false,
      audio: caps?.promptCapabilities?.audio ?? false,
      embeddedContext: caps?.promptCapabilities?.embeddedContext ?? false,
    },
    mcpCapabilities: { http: caps?.mcpCapabilities?.http ?? false, sse: caps?.mcpCapabilities?.sse ?? false },
    modes: modeState
      ? boundedItems(modeState.availableModes, (raw) => raw)
      : boundedItems(configOptionValues(sessionRecord.configOptions, 'mode'), fromConfigOption),
    models: (modelState
      ? boundedItems(modelState.availableModels, (raw) => ({ ...raw, id: raw.modelId }))
      : boundedItems(configOptionValues(sessionRecord.configOptions, 'model'), fromConfigOption)
    ).map(({ id, name }) => ({ id, name })),
  }
}
