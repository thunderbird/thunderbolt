/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { DeploymentConnection, DeploymentConnectionReader } from '@/org/deployment-connections'
import { deploymentProviders } from '@/org/deployment-providers'
import { anthropicEnvDefaultsOff, openAIEnvDefaultsOff, withWireHeaders } from '@/org/model-upstream'
import { getPostHogClient, isPostHogConfigured } from '@/posthog/client'
import { elapsedMs } from '@/utils/timing'
import Anthropic from '@anthropic-ai/sdk'
import { OpenAI as PostHogOpenAI } from '@posthog/ai'
import { AsyncLocalStorage } from 'node:async_hooks'
import OpenAI from 'openai'
import type { PostHog } from 'posthog-node'
import type { ManagedInferenceIdentity } from './usage-ledger'

export type InferenceProvider = ManagedInferenceIdentity['provider']

export type InferenceClient = {
  client: OpenAI | PostHogOpenAI
  provider: InferenceProvider
}

/** The caller an upstream attempt belongs to, so `/v1/chat` and hosted-agent traffic can be told apart. */
type InferenceUpstreamSource = 'chat' | 'agent'

export type InferenceUpstreamAttemptLog = {
  event: 'inference_upstream_attempt'
  provider: InferenceProvider
  source: InferenceUpstreamSource
  attempt: number
  method: string
  host: string
  status: number | null
  duration_ms: number
  retry_after?: string
  rate_limit_headers?: Record<string, string>
}

export type InferenceProxyLatencyLog = {
  event: 'inference_proxy_latency'
  route: string
  provider: InferenceProvider
  model: string
  status: number
  preMs: number
  upstreamMs: number | null
  totalMs: number
  attempts: number
}

export type InferenceUsageLog =
  | {
      event: 'inference_usage_completed'
      provider: InferenceProvider
      model: string
      eventId: string
      transport: 'direct' | 'tinfoil'
    }
  | {
      event: 'inference_usage_inserted'
      provider: InferenceProvider
      model: string
      eventId: string
      outcome: 'inserted' | 'duplicate'
    }

export type InferenceRouteLog =
  | ({ provider: InferenceProvider; model: string; route: string } & (
      | { event: 'inference_connection_timeout' }
      | { event: 'inference_connection_failed' }
      | { event: 'inference_usage_missing' }
      | { event: 'inference_usage_callback_failed' }
    ))
  | InferenceUsageLog

type InferenceLogContext = InferenceUpstreamAttemptLog | InferenceProxyLatencyLog | InferenceRouteLog

type InferenceErrorLog =
  | (ManagedInferenceIdentity & { event: 'inference_price_unavailable' })
  // An org model's stored key is gone or bound to another URL. Names no model, URL or key.
  | { event: 'org_model_key_unusable'; provider: 'org' }
  // A deployment connection a request needs is off or has no key. Names the provider only.
  | { event: 'deployment_connection_unavailable'; provider: 'tinfoil' }
  // An org model's stream broke mid-way. A reason code and an error class, never a message or a body.
  | { event: 'org_model_stream_failed'; provider: 'org'; reason: string; errorClass: string }

export type InferenceLogger = {
  info: (context: InferenceLogContext, message: string) => void
  /** Optional so info-only test loggers still fit; the app's pino logger provides it. */
  error?: (context: InferenceErrorLog, message: string) => void
}

/** Emit inference telemetry without allowing logger failures to alter request control flow. */
export const logInferenceSafely = (
  logger: InferenceLogger | undefined,
  context: InferenceLogContext,
  message: string,
): void => {
  try {
    logger?.info(context, message)
  } catch {
    // Inference behavior must not depend on usage telemetry availability.
  }
}

export type InferenceClientOptions = {
  /** Caller-owned analytics client; never stored in the provider cache. */
  posthogClient?: PostHog
  fetchFn?: typeof fetch
  logger?: InferenceLogger
  /** Monotonic clock used for upstream-attempt instrumentation. */
  nowFn?: () => number
  /** Labels the upstream-attempt logs; defaults to `chat`. */
  source?: InferenceUpstreamSource
}

type InferenceFetchOptions = InferenceClientOptions & {
  provider: InferenceProvider
}

export type InferenceAttemptTracker = {
  attempts: number
  /** Whether an attempt ended without a response, so the provider may have run it. */
  hadUnansweredAttempt: boolean
}

const inferenceAttemptStorage = new AsyncLocalStorage<InferenceAttemptTracker>()

/** Create request-local state used to count OpenAI SDK fetch attempts. */
export const createInferenceAttemptTracker = (): InferenceAttemptTracker => ({
  attempts: 0,
  hadUnansweredAttempt: false,
})

/**
 * Whether the provider refused a failed SDK call on every attempt, so nothing ran and the request's hold can be
 * released. An attempt that got no answer (a connection error or timeout, on any retry) may have run.
 */
export const wasRefusedOnEveryAttempt = (error: { status?: number }, tracker: InferenceAttemptTracker): boolean =>
  error.status !== undefined && !tracker.hadUnansweredAttempt

/** Run an inference SDK call with request-local attempt counting enabled. */
export const runWithInferenceAttemptTracking = <T>(tracker: InferenceAttemptTracker, callback: () => T): T =>
  inferenceAttemptStorage.run(tracker, callback)

/** Read the one-based attempt index emitted by the OpenAI SDK. */
const getAttemptIndex = (input: RequestInfo | URL, init?: RequestInit): number => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  const retryCount = Number(headers.get('X-Stainless-Retry-Count') ?? 0)
  return Number.isFinite(retryCount) ? retryCount + 1 : 1
}

/** Resolve the upstream HTTP method without inspecting request content. */
const getRequestMethod = (input: RequestInfo | URL, init?: RequestInit): string =>
  (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

/** Resolve only the upstream hostname, excluding path, query, and credentials. */
const getRequestHost = (input: RequestInfo | URL): string =>
  new URL(input instanceof Request ? input.url : input.toString()).hostname

/** Collect rate-limit diagnostics while preserving upstream header names. */
const getRateLimitHeaders = (headers: Headers): Record<string, string> =>
  Object.fromEntries([...headers.entries()].filter(([name]) => name.toLowerCase().startsWith('x-ratelimit-')))

/** Emit one structured, body-free log entry for an upstream attempt. */
const logUpstreamAttempt = (
  logger: InferenceLogger | undefined,
  context: Omit<InferenceUpstreamAttemptLog, 'event'>,
) => {
  logger?.info({ event: 'inference_upstream_attempt', ...context }, 'Inference upstream attempt')
}

/**
 * Wrap fetch with safe, per-call upstream telemetry. `attempt` is read from `X-Stainless-Retry-Count`, which
 * only the OpenAI and Anthropic SDKs send: the AI SDK does not, so each of its calls, retries included, logs
 * as its own entry with `attempt: 1`.
 */
export const createInferenceFetch = ({
  provider,
  fetchFn = globalThis.fetch,
  logger,
  nowFn = () => performance.now(),
  source = 'chat',
}: InferenceFetchOptions): typeof fetch => {
  const instrumentedFetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const attempt = getAttemptIndex(input, init)
      const tracker = inferenceAttemptStorage.getStore()
      if (tracker) {
        tracker.attempts = Math.max(tracker.attempts, attempt)
      }

      const startedAt = nowFn()
      const requestContext = {
        provider,
        source,
        attempt,
        method: getRequestMethod(input, init),
        host: getRequestHost(input),
      }

      try {
        const response = await fetchFn(input, init)
        const rateLimitHeaders = getRateLimitHeaders(response.headers)
        const retryAfter = response.headers.get('retry-after')
        const logContext: Omit<InferenceUpstreamAttemptLog, 'event'> = {
          ...requestContext,
          status: response.status,
          duration_ms: elapsedMs(startedAt, nowFn()),
        }
        if (retryAfter !== null) {
          logContext.retry_after = retryAfter
        }
        if (Object.keys(rateLimitHeaders).length > 0) {
          logContext.rate_limit_headers = rateLimitHeaders
        }
        logUpstreamAttempt(logger, logContext)
        return response
      } catch (error) {
        if (tracker) {
          tracker.hadUnansweredAttempt = true
        }
        logUpstreamAttempt(logger, {
          ...requestContext,
          status: null,
          duration_ms: elapsedMs(startedAt, nowFn()),
        })
        throw error
      }
    },
    { preconnect: fetchFn.preconnect },
  )
  return instrumentedFetch
}

/**
 * Derive the `/v1` endpoint from the Anthropic API root. It serves both the OpenAI-compatible API and the
 * native Messages API the AI SDK provider calls.
 */
const getAnthropicV1BaseUrl = (root: string): string => `${root.replace(/\/$/, '')}/v1/`

/** A managed provider called directly with the deployment's own key; tinfoil goes through its enclave instead. */
export type ManagedDirectProvider = Extract<InferenceProvider, 'anthropic' | 'fireworks'>

/** The OpenAI-compatible API root of a managed provider, from its connection's stored URL. */
export const managedProviderBaseUrl = (provider: ManagedDirectProvider, url: string) =>
  provider === 'anthropic' ? getAnthropicV1BaseUrl(url) : url

/**
 * Key, `/v1` API root and instrumented fetch for one managed provider, from its deployment connection. The OpenAI
 * SDK constructor and `createAnthropic` take this shape as-is, and `createOpenAICompatible` takes it alongside its
 * own provider options (`name`, `includeUsage`, `convertUsage`), so every SDK client of a managed provider shares
 * the per-call telemetry of {@link createInferenceFetch} and the `fetchFn` seam.
 */
export const createManagedProviderConnection = (
  provider: ManagedDirectProvider,
  connection: DeploymentConnection,
  { fetchFn, logger, nowFn, source }: InferenceClientOptions = {},
) => ({
  apiKey: connection.key,
  baseURL: managedProviderBaseUrl(provider, connection.url),
  fetch: createInferenceFetch({ provider, fetchFn, logger, nowFn, source }),
})

/** The provider's deployment connection, or a "not configured" error when it is off, removed or has no key. */
const requireConnection = async (connections: DeploymentConnectionReader, provider: ManagedDirectProvider) => {
  const connection = await connections(provider)
  if (!connection) {
    throw new Error(
      `${deploymentProviders[provider].name} is not configured: its deployment connection is off or has no key`,
    )
  }
  return connection
}

/**
 * The OpenAI-compatible client of a managed direct provider, built per request from its stored connection so a
 * key an admin changes applies at once. OpenAI SDK defaults to 2 retries; changing maxRetries is a follow-up
 * decision after collecting attempt data.
 */
export const getInferenceClient = async (
  provider: ManagedDirectProvider,
  connections: DeploymentConnectionReader,
  options: InferenceClientOptions = {},
): Promise<InferenceClient> => {
  const { fetchFn, logger, nowFn, posthogClient } = options
  const connection = await requireConnection(connections, provider)
  const managed = createManagedProviderConnection(provider, connection, { fetchFn, logger, nowFn })
  // Only the wire's headers and the stored key go out, whatever the SDK took from the server's env.
  const params = {
    ...managed,
    ...openAIEnvDefaultsOff,
    fetch: withWireHeaders(managed.fetch, { wire: 'openai', key: connection.key }),
  }
  const client = isPostHogConfigured()
    ? new PostHogOpenAI({ ...params, posthog: posthogClient ?? getPostHogClient(fetchFn) })
    : new OpenAI(params)
  return { client, provider }
}

/** The native Anthropic Messages client used by cache-enabled managed models, built per request like the above. */
export const getAnthropicMessagesClient = async (
  connections: DeploymentConnectionReader,
  options: InferenceClientOptions = {},
): Promise<Anthropic> => {
  const { fetchFn, logger, nowFn } = options
  const connection = await requireConnection(connections, 'anthropic')
  return new Anthropic({
    apiKey: connection.key,
    ...anthropicEnvDefaultsOff,
    // The SDK appends `/v1/messages` to the API root, which is stored with a trailing slash.
    baseURL: connection.url.replace(/\/+$/, ''),
    // Only the wire's headers and the stored key go out, whatever the SDK took from the server's env.
    fetch: withWireHeaders(createInferenceFetch({ provider: 'anthropic', fetchFn, logger, nowFn }), {
      wire: 'anthropic',
      key: connection.key,
    }),
  })
}
