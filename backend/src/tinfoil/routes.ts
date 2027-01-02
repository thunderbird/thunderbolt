/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type { Auth } from '@/auth/elysia-plugin'
import { getSettings } from '@/config/settings'
import { errorKindFromStatus } from '@/inference/error-kind'
import type { InferenceLogger } from '@/inference/client'
import {
  admitManagedRequest,
  createUsageCallbacks,
  createUsageTelemetry,
  recordTokenCounts,
  type ManagedRequestUser,
  type UsageCallbacks,
} from '@/inference/managed-request'
import { createMeteredRouteGuard } from '@/inference/metered-route-guard'
import { calculateMaxInferenceCost, type InferenceLedgerDatabase } from '@/inference/usage-ledger'
import { createMembershipCheck, resolveModelForCall } from '@/org/models'
import { modelUnavailableResponse } from '@/org/inference'
import { createDeploymentConnectionReader, type DeploymentConnectionReader } from '@/org/deployment-connections'
import { deploymentProviders } from '@/org/deployment-providers'
import { safeErrorHandler } from '@/middleware/error-handling'
import { captureInferenceError } from '@/posthog/client'
import { capStream } from '@/proxy/streaming'
import { filterHeaders } from '@/utils/request'
import { elapsedMs } from '@/utils/timing'
import { tinfoilUpstreamIdleTimeoutMessage, tinfoilUpstreamTimeoutMessage } from '@shared/tinfoil-proxy'
import { defaultModelGlm53 } from '@shared/defaults/models'
import { inferenceModelHeader } from '@shared/inference-usage'
import { Elysia, type AnyElysia, type Context } from 'elysia'
import { fetchPublicWithTrailers, type TinfoilFetch, type TinfoilResponse } from './trailer-fetch'
import { tinfoilUpstreamOriginStore, type TinfoilUpstreamOriginStore } from './upstream-origin'
import {
  parseTinfoilUsageMetrics,
  tinfoilModelHeader,
  tinfoilRequestUsageMetricsHeader,
  tinfoilUsageMetricsHeader,
} from './usage-metrics'

const allowedMethods = new Set(['GET', 'POST', 'OPTIONS'])
const bodylessMethods = new Set(['GET', 'OPTIONS'])
/**
 * The only upstream paths a client may POST to. Chat is metered and voice is not yet. Any other POST would spend
 * the operator's key outside the quota, so it gets a 404.
 */
const allowedPostPaths = new Set(['/v1/chat/completions', '/v1/audio/transcriptions', '/v1/audio/speech'])
const defaultUpstreamHeadersTimeoutMs = 30_000
const defaultUpstreamIdleTimeoutMs = 60_000
const abruptResponseCloseTimeoutSeconds = 1
const upstreamHeadersTimeoutError = new DOMException(tinfoilUpstreamTimeoutMessage, 'TimeoutError')
const upstreamIdleTimeoutError = new DOMException(tinfoilUpstreamIdleTimeoutMessage, 'TimeoutError')
const tinfoilEnclaveUrlHeader = 'x-tinfoil-enclave-url'
const tinfoilProxyTimingHeader = 'X-Proxy-Timing'
const serverTimingHeader = 'Server-Timing'
const upstreamRequestHeaderBlocklist = new Set([
  'authorization',
  'x-api-key',
  'host',
  'cookie',
  'connection',
  tinfoilEnclaveUrlHeader,
  'x-app-version',
  'x-app-language',
  'x-device-id',
  'x-device-name',
  inferenceModelHeader.toLowerCase(),
])

export type TinfoilProxyLatencyLog = {
  event: 'tinfoil_proxy_latency'
  route: string
  status: number
  preHandlerMs: number
  handlerToUpstreamFetchMs: number | null
  upstreamFetchToHeadersMs: number | null
  handlerToOutcomeMs: number
}

export type TinfoilProxyLogger = {
  info: (context: TinfoilProxyLatencyLog, message: string) => void
}

const textResponse = (status: number, body: string): Response =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain' } })

/** Format available Tinfoil proxy phases using the Server-Timing header syntax. */
const formatServerTiming = (
  preHandlerMs: number,
  handlerToUpstreamFetchMs: number | null,
  upstreamFetchToHeadersMs: number | null,
): string =>
  [
    `pre;dur=${preHandlerMs}`,
    handlerToUpstreamFetchMs === null ? null : `fetch;dur=${handlerToUpstreamFetchMs}`,
    upstreamFetchToHeadersMs === null ? null : `headers;dur=${upstreamFetchToHeadersMs}`,
  ]
    .filter((metric): metric is string => metric !== null)
    .join(', ')

/** Check whether an error's cause chain contains the target value. */
const errorCauseIncludes = (error: unknown, target: unknown): boolean =>
  error instanceof Error && (error.cause === target || errorCauseIncludes(error.cause, target))

/** Identify fetch rejection caused by the downstream client closing its request. */
const isClientAbortError = (error: unknown, requestSignal: AbortSignal): boolean =>
  requestSignal.aborted ||
  (error instanceof Error && error.name === 'AbortError' && errorCauseIncludes(error, requestSignal))

/** Decode percent escapes only for managed-policy path comparison. */
const decodePolicyPathname = (pathname: string): string => {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

/**
 * Charge a managed chat from the enclave's usage report, which arrives as a response header when unstreamed and as
 * an HTTP trailer after a streamed body. A rejected request usually carries no report and costs nothing, so its
 * hold is released. A successful response without one is logged as missing, and its hold stays charged.
 */
const recordEnclaveUsage = async (upstream: TinfoilResponse, callbacks: UsageCallbacks): Promise<void> => {
  try {
    const report =
      upstream.headers.get(tinfoilUsageMetricsHeader) ?? (await upstream.trailers)?.get(tinfoilUsageMetricsHeader)
    const counts = report ? parseTinfoilUsageMetrics(report) : null
    if (counts) {
      await recordTokenCounts(callbacks, counts)
      return
    }
    if (upstream.ok) {
      callbacks.onUsageMissing()
      return
    }
    await callbacks.release()
  } finally {
    await callbacks.onEnd()
  }
}

/** How far a client may fall behind the enclave before it is disconnected instead of buffered. */
const maxUnreadResponseBytes = 1024 * 1024
const slowClientError = new DOMException('The client fell too far behind the Tinfoil response', 'AbortError')

/**
 * Forward the body to the client and keep reading it to the end whatever the client does, so the usage trailer
 * still arrives after a Stop. A client more than `maxUnreadResponseBytes` behind is cut off rather than buffered:
 * through `cutOff`, which resets its socket, or by erroring its stream when there is no server to do that. The
 * read is released once the client is gone and the upstream request has been aborted. The client's stream closes
 * only after `usageHandled` resolves (the usage recorded, logged as missing, or the hold released), so a client
 * that sends its next request at once finds this request's hold settled or gone.
 */
const relayToEnd = (
  body: ReadableStream<Uint8Array>,
  upstreamSignal: AbortSignal,
  cutOff: (() => void) | undefined,
  usageHandled: Promise<void>,
): ReadableStream<Uint8Array> => {
  const reader = body.getReader()
  const client = { attached: true }
  const release = () => {
    if (!client.attached && upstreamSignal.aborted) {
      // The upstream request is already over, so a failed cancel has nothing left to report.
      void reader.cancel().catch(() => {})
    }
  }
  upstreamSignal.addEventListener('abort', release, { once: true })

  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        const forward = (chunk: Uint8Array) => {
          if (client.attached && (controller.desiredSize ?? 0) <= 0) {
            client.attached = false
            if (cutOff) {
              cutOff()
            } else {
              controller.error(slowClientError)
            }
          }
          if (client.attached) {
            controller.enqueue(chunk)
          }
        }
        const pump = async () => {
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            forward(chunk.value)
          }
          await usageHandled
          if (client.attached && !upstreamSignal.aborted) {
            controller.close()
          }
        }
        void pump().catch((error: Error) => {
          // capStream reports the failure itself; a client that already left needs nothing more.
          if (client.attached) {
            controller.error(error)
          }
        })
      },
      cancel: () => {
        client.attached = false
        release()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: maxUnreadResponseBytes }),
  )
}

const isTinfoilHost = (hostname: string) => hostname === 'tinfoil.sh' || hostname.endsWith('.tinfoil.sh')

/**
 * Resolve an optional ATC-assigned enclave origin, applying the configured API path prefix. The header applies only
 * while the stored URL is itself a tinfoil.sh host: a key bound elsewhere goes only there.
 */
const resolveEnclaveUrl = (
  assignedEnclaveUrl: string | null,
  fallbackEnclaveUrl: string,
  apiPathPrefix: string,
): string | null => {
  if (assignedEnclaveUrl === null || !isTinfoilHost(new URL(fallbackEnclaveUrl).hostname)) {
    return fallbackEnclaveUrl
  }

  try {
    const parsedUrl = new URL(assignedEnclaveUrl)

    if (parsedUrl.protocol !== 'https:' || !isTinfoilHost(parsedUrl.hostname)) {
      return null
    }

    return `${parsedUrl.origin}${apiPathPrefix}`
  } catch {
    return null
  }
}

type ProxyToEnclaveOptions = {
  requestStartedAt: number
  request: Request
  wildcard: string
  server: Bun.Server<unknown> | null
  /** The route's `ctx.set`: the timing headers go on its headers, and admission sets its status. */
  set: Pick<Context['set'], 'headers' | 'status'>
  user: ManagedRequestUser
}

/** Forwards HPKE-encrypted bodies to the Tinfoil enclave; injects the stored Tinfoil connection's key. */
export type CreateTinfoilRoutesOptions = {
  auth: Auth
  database: InferenceLedgerDatabase & QueryableDatabase
  /** The upstream transport. Defaults to {@link fetchPublicWithTrailers}, which can read a stream's usage trailer. */
  fetchFn?: TinfoilFetch
  logger?: TinfoilProxyLogger
  usageLogger?: InferenceLogger
  /** Monotonic clock used for latency instrumentation. */
  nowFn?: () => number
  rateLimit?: AnyElysia
  /** The deployment's provider connections; defaults to reading them from `database` per request. */
  deploymentConnections?: DeploymentConnectionReader
  /** Override the enclave bearer key (a test seam). Defaults to the Tinfoil connection's, read per request. */
  apiKey?: string
  /**
   * The enclave URL for the `apiKey` override, and ignored without it: a stored key goes only to its stored URL,
   * and `X-Tinfoil-Enclave-Url` steers it only while that URL is a tinfoil.sh host. Defaults to Tinfoil's own.
   */
  enclaveUrl?: string
  /** Time allowed for upstream response headers. Defaults to 30 seconds. */
  upstreamHeadersTimeoutMs?: number
  /** Maximum idle time between upstream response chunks. Defaults to 60 seconds. */
  upstreamIdleTimeoutMs?: number
  upstreamOriginStore?: Pick<TinfoilUpstreamOriginStore, 'record'>
  captureInferenceErrorFn?: typeof captureInferenceError
}

export const createTinfoilRoutes = (options: CreateTinfoilRoutesOptions) => {
  const { auth, database, rateLimit } = options
  const fetchFn = options.fetchFn ?? fetchPublicWithTrailers
  const logger = options.logger
  const usageLogger = options.usageLogger
  const nowFn = options.nowFn ?? (() => performance.now())
  const settings = getSettings()
  const deploymentConnections = options.deploymentConnections ?? createDeploymentConnectionReader(database)
  /** The enclave's key and URL for this request, or null when the Tinfoil connection is off or has no key. */
  const readEnclave = async () => {
    const connection =
      options.apiKey === undefined
        ? await deploymentConnections('tinfoil')
        : { key: options.apiKey, url: options.enclaveUrl ?? deploymentProviders.tinfoil.defaultUrl }
    if (!connection?.key) {
      return null
    }
    // A stored key goes only to its stored URL (see `resolveEnclaveUrl`); `enclaveUrl` applies only beside `apiKey`.
    const url = connection.url.replace(/\/+$/, '')
    return { apiKey: connection.key, enclaveUrl: url, apiPathPrefix: new URL(url).pathname.replace(/\/$/, '') }
  }
  const upstreamHeadersTimeoutMs = options.upstreamHeadersTimeoutMs ?? defaultUpstreamHeadersTimeoutMs
  const upstreamIdleTimeoutMs = options.upstreamIdleTimeoutMs ?? defaultUpstreamIdleTimeoutMs
  const upstreamOriginStore = options.upstreamOriginStore ?? tinfoilUpstreamOriginStore
  const captureInferenceErrorFn = options.captureInferenceErrorFn ?? captureInferenceError

  const proxyToEnclave = async ({
    requestStartedAt,
    request,
    wildcard,
    server,
    set,
    user,
  }: ProxyToEnclaveOptions): Promise<Response> => {
    const handlerStartedAt = nowFn()
    const preHandlerMs = elapsedMs(requestStartedAt, handlerStartedAt)
    const requestUrl = new URL(request.url)
    const route = requestUrl.pathname
    const method = request.method.toUpperCase()
    const recordLatency = ({
      status,
      completedAt,
      upstreamFetchStartedAt = null,
      upstreamHeadersReceivedAt = null,
    }: {
      status: number
      completedAt: number
      upstreamFetchStartedAt?: number | null
      upstreamHeadersReceivedAt?: number | null
    }) => {
      const handlerToUpstreamFetchMs =
        upstreamFetchStartedAt === null ? null : elapsedMs(handlerStartedAt, upstreamFetchStartedAt)
      const upstreamFetchToHeadersMs =
        upstreamFetchStartedAt === null || upstreamHeadersReceivedAt === null
          ? null
          : elapsedMs(upstreamFetchStartedAt, upstreamHeadersReceivedAt)
      const latency: TinfoilProxyLatencyLog = {
        event: 'tinfoil_proxy_latency',
        route,
        status,
        preHandlerMs,
        handlerToUpstreamFetchMs,
        upstreamFetchToHeadersMs,
        handlerToOutcomeMs: elapsedMs(handlerStartedAt, completedAt),
      }

      set.headers[tinfoilProxyTimingHeader] =
        `pre=${preHandlerMs};fetch=${handlerToUpstreamFetchMs ?? 'na'};headers=${upstreamFetchToHeadersMs ?? 'na'}`
      set.headers[serverTimingHeader] = formatServerTiming(
        preHandlerMs,
        handlerToUpstreamFetchMs,
        upstreamFetchToHeadersMs,
      )
      logger?.info(latency, 'Tinfoil proxy latency')
    }

    if (!allowedMethods.has(method)) {
      recordLatency({ status: 405, completedAt: nowFn() })
      return textResponse(405, 'Method not allowed')
    }

    const enclave = await readEnclave()
    if (!enclave) {
      usageLogger?.error?.(
        { event: 'deployment_connection_unavailable', provider: 'tinfoil' },
        'The Tinfoil connection is off or has no key',
      )
      recordLatency({ status: 503, completedAt: nowFn() })
      return textResponse(503, 'Tinfoil provider not configured')
    }
    const { apiKey, enclaveUrl, apiPathPrefix: enclaveApiPathPrefix } = enclave

    // ATC dynamically assigns the enclave whose HPKE key sealed this body, so forwarding elsewhere guarantees a
    // key-config 422; only HTTPS tinfoil.sh hosts are accepted here as the SSRF guard.
    const upstreamBaseUrl = resolveEnclaveUrl(
      request.headers.get(tinfoilEnclaveUrlHeader),
      enclaveUrl,
      enclaveApiPathPrefix,
    )
    if (upstreamBaseUrl === null) {
      recordLatency({ status: 400, completedAt: nowFn() })
      return textResponse(400, 'Invalid X-Tinfoil-Enclave-Url: expected an HTTPS tinfoil.sh host')
    }

    const subpath = wildcard.startsWith('/') ? wildcard : `/${wildcard}`
    const search = requestUrl.search
    const upstreamUrl = `${upstreamBaseUrl}${subpath}${search}`
    const upstreamPath = decodePolicyPathname(new URL(upstreamUrl).pathname)
    if (method === 'POST' && !allowedPostPaths.has(upstreamPath)) {
      recordLatency({ status: 404, completedAt: nowFn() })
      return textResponse(404, 'Not found')
    }
    upstreamOriginStore.record(upstreamUrl, enclaveUrl)

    let metered: { model: string; usage: UsageCallbacks } | null = null
    const isManagedChat = method === 'POST' && upstreamPath === '/v1/chat/completions'
    // Preserve the default for clients predating the header.
    const modelSlug = request.headers.get(inferenceModelHeader) ?? defaultModelGlm53.model
    // The model is resolved on managed chat only: voice runs on the same default identity.
    const resolved = isManagedChat
      ? await resolveModelForCall(
          database,
          { rowId: null, wire: modelSlug, confidential: true },
          user,
          createMembershipCheck(auth, database),
        )
      : null
    if (
      resolved &&
      (resolved.state === 'unknown' || (resolved.state === 'ready' && resolved.identity.provider !== 'tinfoil'))
    ) {
      recordLatency({ status: 400, completedAt: nowFn() })
      return textResponse(400, `Invalid ${inferenceModelHeader}: expected a confidential managed model`)
    }
    if (resolved?.state === 'unavailable') {
      recordLatency({ status: 404, completedAt: nowFn() })
      return modelUnavailableResponse()
    }
    if (resolved?.state === 'ready') {
      const { identity, contextWindow } = resolved
      // The body is sealed for the enclave, so only the model's context window bounds the request's tokens.
      const admission = await admitManagedRequest({
        database,
        settings,
        identity,
        user,
        usageLimits: { auth, database },
        set,
        // Prompt and output share the window, so the cost is at most the whole window billed at the higher of the
        // two rates.
        maxCostNanoUsd: (price) => {
          const allPrompt = calculateMaxInferenceCost(price, contextWindow, 0)
          const allOutput = calculateMaxInferenceCost(price, 0, contextWindow)
          return allPrompt > allOutput ? allPrompt : allOutput
        },
        logger: usageLogger,
      })
      if (admission instanceof Response) {
        recordLatency({ status: admission.status, completedAt: nowFn() })
        return admission
      }
      const { eventId, price } = admission
      metered = {
        model: identity.model,
        usage: createUsageCallbacks({
          database,
          eventId,
          userId: user.id,
          price,
          telemetry: createUsageTelemetry({ eventId, logger: usageLogger, ...identity, route, transport: 'tinfoil' }),
        }),
      }
    }

    const headers = new Headers()
    request.headers.forEach((value, key) => {
      if (upstreamRequestHeaderBlocklist.has(key.toLowerCase())) {
        return
      }
      headers.set(key, value)
    })
    headers.set('Authorization', `Bearer ${apiKey}`)
    if (metered) {
      headers.set(tinfoilRequestUsageMetricsHeader, 'true')
      headers.set(tinfoilModelHeader, metered.model)
    }

    const body = bodylessMethods.has(method) ? null : request.body
    const upstreamController = new AbortController()
    // A metered chat keeps running when the client disconnects, so its usage report still arrives after Stop.
    const signal = metered ? upstreamController.signal : AbortSignal.any([request.signal, upstreamController.signal])
    const headersTimeoutId = setTimeout(
      () => upstreamController.abort(upstreamHeadersTimeoutError),
      upstreamHeadersTimeoutMs,
    )
    const upstreamFetchStartedAt = nowFn()
    let hasCapturedInferenceError = false

    try {
      const upstream = await fetchFn(upstreamUrl, { method, headers, body, signal })
      const upstreamHeadersReceivedAt = nowFn()

      // Strip upstream CORS headers: the enclave emits a duplicated
      // `Access-Control-Allow-Credentials: true, true`, which browsers reject
      // outright. Our own cors() middleware sets the correct CORS headers for
      // our origin (including Ehbp-Response-Nonce in expose-headers). `Trailer` announces the usage trailer, which
      // the backend reads and never relays.
      const responseHeaders = filterHeaders(upstream.headers, [
        'transfer-encoding',
        'connection',
        'trailer',
        /^access-control-/i,
      ])

      const cappedBody = upstream.body
        ? capStream(upstream.body, {
            idleTimeoutMs: upstreamIdleTimeoutMs,
            onIdle: 'error',
            idleError: upstreamIdleTimeoutError,
            onAbort: (reason) => {
              upstreamController.abort(upstreamIdleTimeoutError)
              if (reason !== 'idle' || request.signal.aborted || hasCapturedInferenceError) {
                return
              }
              hasCapturedInferenceError = true
              captureInferenceErrorFn({
                provider: 'tinfoil',
                status: 504,
                errorKind: 'connection',
                phase: 'stream',
              })
            },
            // Bun serializes controller.error() after headers as clean chunked EOF.
            // Keep body pending and let native request timeout reset socket instead.
            onIdleError: server ? () => server.timeout(request, abruptResponseCloseTimeoutSeconds) : undefined,
          }).stream
        : null
      const usageHandled = metered ? recordEnclaveUsage(upstream, metered.usage) : null
      const responseBody =
        usageHandled && cappedBody
          ? relayToEnd(
              cappedBody,
              upstreamController.signal,
              server ? () => server.timeout(request, abruptResponseCloseTimeoutSeconds) : undefined,
              usageHandled,
            )
          : cappedBody

      const response = new Response(responseBody, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      })
      recordLatency({
        status: upstream.status,
        completedAt: upstreamHeadersReceivedAt,
        upstreamFetchStartedAt,
        upstreamHeadersReceivedAt,
      })

      // The enclave body is HPKE-opaque, so only
      // status + subpath are readable here. Record non-2xx upstreams so a Tinfoil
      // failure stays diagnosable from telemetry without touching the stream.
      if (!upstream.ok) {
        hasCapturedInferenceError = true
        captureInferenceErrorFn({
          provider: 'tinfoil',
          status: upstream.status,
          errorKind: errorKindFromStatus(upstream.status),
        })
      }

      return response
    } catch (error) {
      // No response, so no report: the enclave may have run the request, and its hold stays charged.
      await metered?.usage.onEnd()
      const completedAt = nowFn()
      const isClientAbort = isClientAbortError(error, request.signal)
      const status = isClientAbort ? 499 : error === upstreamHeadersTimeoutError ? 504 : 500
      recordLatency({
        status,
        completedAt,
        upstreamFetchStartedAt,
      })

      if (!isClientAbort && !hasCapturedInferenceError) {
        hasCapturedInferenceError = true
        captureInferenceErrorFn({
          provider: 'tinfoil',
          status,
          errorKind: 'connection',
        })
      }

      if (error === upstreamHeadersTimeoutError) {
        return textResponse(504, tinfoilUpstreamTimeoutMessage)
      }
      throw error
    } finally {
      clearTimeout(headersTimeoutId)
    }
  }

  return new Elysia({ prefix: '/tinfoil' })
    .onError(safeErrorHandler)
    .decorate('tinfoilRequestStartedAt', 0)
    .onRequest((ctx) => {
      // onRequest hooks become app-wide when plugins merge, so avoid timing unrelated routes.
      if (!ctx.request.url.includes('/tinfoil/')) {
        return
      }
      ctx.tinfoilRequestStartedAt = nowFn()
    })
    .use(
      createMeteredRouteGuard({
        auth,
        database,
        cliDeviceRegistrationEnabled: settings.cliDeviceRegistrationEnabled,
        allowPersonalAccessTokens: settings.confidentialApiKeysEnabled,
        rateLimit,
      }),
    )
    .all(
      // The wildcard-derived subpath survives changes to the outer mount prefix (e.g. `/v1` in src/index.ts).
      '/*',
      (ctx) =>
        proxyToEnclave({
          requestStartedAt: ctx.tinfoilRequestStartedAt,
          request: ctx.request,
          wildcard: ctx.params['*'] ?? '',
          server: ctx.server,
          set: ctx.set,
          user: ctx.user,
        }),
      // Keeps the request stream untouched so the HPKE-encrypted payload reaches the upstream unchanged, even
      // for recognised content types.
      { parse: 'none' },
    )
}
