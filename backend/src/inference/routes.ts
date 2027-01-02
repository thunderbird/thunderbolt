/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/elysia-plugin'
import { getSettings } from '@/config/settings'
import { classifyInferenceError } from '@/inference/error-kind'
import { createErrorResponse, getErrorStatus, getSafeErrorMessage, safeErrorHandler } from '@/middleware/error-handling'
import { captureInferenceError, getPostHogClient, isPostHogConfigured } from '@/posthog/client'
import { createAnthropicSSEStream } from '@/utils/anthropic-streaming'
import { createSSEStreamFromCompletion, invokeObserverSafely } from '@/utils/streaming'
import { elapsedMs } from '@/utils/timing'
import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk'
import type Anthropic from '@anthropic-ai/sdk'
import type { MessageCreateParamsStreaming, RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages'
import type { OpenAI as PostHogOpenAI } from '@posthog/ai'
import { Elysia, type AnyElysia, type Context } from 'elysia'
import { APIConnectionError, APIConnectionTimeoutError, APIError } from 'openai'
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions'
import { z } from 'zod'
import type { PostHog } from 'posthog-node'
import {
  createInferenceAttemptTracker,
  createInferenceFetch,
  getAnthropicMessagesClient,
  getInferenceClient,
  logInferenceSafely,
  runWithInferenceAttemptTracking,
  wasRefusedOnEveryAttempt,
  type InferenceAttemptTracker,
  type InferenceClient,
  type InferenceLogger,
  type InferenceProvider,
  type InferenceProxyLatencyLog,
  type ManagedDirectProvider,
} from './client'
import {
  admitManagedRequest,
  createUsageCallbacks,
  createUsageTelemetry,
  estimateTokens,
  maxPromptTokens,
  type ManagedRequestUser,
} from './managed-request'
import { createMeteredRouteGuard } from './metered-route-guard'
import { calculateMaxInferenceCost, type InferenceTokenCounts, type ManagedInferenceIdentity } from './usage-ledger'
import type { db as DbType } from '@/db/client'
import { createDeploymentConnectionReader, type DeploymentConnectionReader } from '@/org/deployment-connections'
import {
  modelUnavailableResponse,
  wrongApiResponse,
  orgUpstreamFailureResponse,
  mapEvents,
  readOrgUpstream,
  withBodyFreeError,
} from '@/org/inference'
import {
  createOrgAnthropicClient,
  createOrgOpenAIClient,
  isOrgModelUpstreamError,
  type OrgModelUpstream,
} from '@/org/model-upstream'
import {
  createMembershipCheck,
  resolveModelForCall,
  type ModelCallConnection,
  type ModelCallUser,
  type ResolvedModel,
} from '@/org/models'
import type { DnsLookup } from '@/utils/url-validation'
import { orgModelWireOf } from '@shared/org-models'
import { inferenceModelIdHeader } from '@shared/inference-usage'

type Message = { role: string; content: unknown }

const privilegedRoles = new Set(['developer', 'system'])
const inferenceProxyTimingHeader = 'X-Proxy-Timing'
const serverTimingHeader = 'Server-Timing'

const anthropicFunctionToolSchema = z.object({ name: z.string(), type: z.literal('custom').optional() }).passthrough()
const anthropicMessagesRequestSchema = z.object({
  model: z.string(),
  messages: z.array(z.unknown()),
  max_tokens: z.number().int().positive(),
  stream: z.literal(true),
  system: z.unknown().optional(),
  tools: z.array(anthropicFunctionToolSchema).optional(),
  thinking: z.unknown().optional(),
  output_config: z.unknown().optional(),
  tool_choice: z.unknown().optional(),
  stop_sequences: z.array(z.string()).optional(),
})

type OutputLimitField = 'max_completion_tokens' | 'max_tokens'

/** The output limit an OpenAI-wire request asks for, and the field it used; null when it sets none. */
const requestedOutputLimit = (body: Pick<ChatCompletionCreateParamsStreaming, OutputLimitField>) => {
  for (const field of ['max_completion_tokens', 'max_tokens'] as const) {
    const tokens = body[field]
    if (tokens != null && Number.isInteger(tokens) && tokens > 0) {
      return { field, tokens }
    }
  }
  return null
}

/** Downgrade developer/system roles to user for all messages except the first (the legitimate system prompt). */
const sanitizeMessageRoles = (messages: Message[]): Message[] =>
  messages.map((msg, i) => (i > 0 && privilegedRoles.has(msg.role) ? { ...msg, role: 'user' } : msg))

export type CreateInferenceRoutesOptions = {
  auth: Auth
  captureInferenceErrorFn?: typeof captureInferenceError
  database: typeof DbType
  fetchFn?: typeof fetch
  getClient?: (provider: ManagedDirectProvider) => InferenceClient | Promise<InferenceClient>
  getMessagesClient?: () => Anthropic | Promise<Anthropic>
  /** The deployment's provider connections; defaults to reading them from `database` per request. */
  deploymentConnections?: DeploymentConnectionReader
  isPostHogConfiguredFn?: () => boolean
  posthogClient?: PostHog
  logger?: InferenceLogger
  /** Monotonic clock used for route latency and upstream-attempt instrumentation. */
  nowFn?: () => number
  rateLimit?: AnyElysia
  /** DNS for the SSRF guard on org model calls; tests inject a fixed resolver. */
  dnsLookup?: DnsLookup
}

type DirectAdmission = {
  identity: ManagedInferenceIdentity
  user: ManagedRequestUser
  set: Pick<Context['set'], 'status'>
  route: string
  promptTokens: number
  /** The most the request may write. */
  outputTokens: number
  /** The request body, which prices the prompt of a call the member cut after it began streaming. */
  requestText: string
  /** The member's request signal, when the provider call ends with it: a call it cut is settled on what streamed. */
  memberSignal?: AbortSignal
}

type EventStream<Event> = AsyncIterable<Event> & { controller: AbortController }

/** Text a stream event carries, from either wire: message text, tool-call arguments and thinking. */
const streamedText = (event: RawMessageStreamEvent | ChatCompletionChunk): string => {
  const { choices, delta } = event as {
    choices?: { delta?: { content?: string | null; tool_calls?: { function?: { arguments?: string } }[] } }[]
    delta?: { text?: string; partial_json?: string; thinking?: string }
  }
  const message = choices?.[0]?.delta
  return [
    message?.content,
    ...(message?.tool_calls ?? []).map((call) => call.function?.arguments),
    delta?.text,
    delta?.partial_json,
    delta?.thinking,
  ].join('')
}

/** Format inference phases using Server-Timing header syntax. */
const formatServerTiming = (preMs: number, upstreamMs: number, totalMs: number): string =>
  `pre;dur=${preMs}, upstream;dur=${upstreamMs}, total;dur=${totalMs}`

type LatencyRecorderOptions = {
  attemptTracker: InferenceAttemptTracker
  handlerStartedAt: number
  headers: Record<string, string | number>
  logger?: InferenceLogger
  model: string
  provider: InferenceProvider
  requestStartedAt: number
  route: string
}

/** Emit route phase telemetry in structured logs and response headers. */
const createLatencyRecorder = ({
  attemptTracker,
  handlerStartedAt,
  headers,
  logger,
  model,
  provider,
  requestStartedAt,
  route,
}: LatencyRecorderOptions) => {
  const preMs = elapsedMs(requestStartedAt, handlerStartedAt)
  return (
    status: number,
    completedAt: number,
    upstreamMs: number | null = elapsedMs(handlerStartedAt, completedAt),
  ) => {
    const totalMs = elapsedMs(requestStartedAt, completedAt)
    const { attempts } = attemptTracker
    const latency: InferenceProxyLatencyLog = {
      event: 'inference_proxy_latency',
      route,
      provider,
      model,
      status,
      preMs,
      upstreamMs,
      totalMs,
      attempts,
    }
    if (upstreamMs !== null) {
      headers[inferenceProxyTimingHeader] = `pre=${preMs};upstream=${upstreamMs};total=${totalMs};attempts=${attempts}`
      headers[serverTimingHeader] = formatServerTiming(preMs, upstreamMs, totalMs)
    }
    logInferenceSafely(logger, latency, 'Inference proxy latency')
  }
}

/** Merge middleware headers into a raw streaming response. */
export const streamingResponseHeaders = (headers: Context['set']['headers']) => ({
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  ...Object.fromEntries(
    Object.entries(headers)
      .filter(([, value]) => value != null)
      .map(([key, value]) => [key, String(value)]),
  ),
})

/**
 * How long a direct provider call may run, even after the client leaves. The fetch idle timeout ends a silent
 * stream, but the provider's keep-alive pings reset it, so a stalled stream needs a deadline of its own. The
 * deadline is long enough for the longest answer the model's output limit allows.
 */
const providerCallDeadlineMs = 2 * 60 * 60 * 1000

/** Run a step that comes before the provider call. If it throws, release the request's hold: nothing was spent. */
const prepareOrReleaseHold = async <T>(
  usage: { release: () => Promise<void> },
  prepare: () => T | Promise<T>,
): Promise<T> => {
  try {
    // Awaited here, so a factory that rejects releases the hold too.
    return await prepare()
  } catch (error) {
    await usage.release()
    throw error
  }
}

/**
 * Inference API routes
 */
export const createInferenceRoutes = (options: CreateInferenceRoutesOptions) => {
  const { auth, database, fetchFn, logger, rateLimit } = options
  const settings = getSettings()
  const nowFn = options.nowFn ?? (() => performance.now())
  const isPostHogConfiguredFn = options.isPostHogConfiguredFn ?? isPostHogConfigured
  const captureInferenceErrorFn = options.captureInferenceErrorFn ?? captureInferenceError
  const deploymentConnections = options.deploymentConnections ?? createDeploymentConnectionReader(database)
  const getClient =
    options.getClient ??
    ((provider: ManagedDirectProvider) =>
      getInferenceClient(provider, deploymentConnections, { fetchFn, logger, nowFn }))
  const getMessagesClient =
    options.getMessagesClient ?? (() => getAnthropicMessagesClient(deploymentConnections, { fetchFn, logger, nowFn }))
  const isMember = createMembershipCheck(auth, database)

  /**
   * The model a request names on `wire`, or the response that refuses it. An id that names nothing, and a
   * Tinfoil model, which only its sealed proxy serves, are the error every unknown model has always been. An
   * admin's model answers only on its provider's wire.
   */
  const resolveForWire = async (
    wireId: string,
    rowId: string | null,
    user: ModelCallUser,
    wire: OrgModelUpstream['wire'],
  ): Promise<Response | Extract<ResolvedModel, { state: 'ready' }>> => {
    const resolved = await resolveModelForCall(database, { rowId, wire: wireId, confidential: false }, user, isMember)
    if (resolved.state === 'unavailable') {
      return modelUnavailableResponse()
    }
    if (resolved.state === 'unknown' || resolved.connection.provider === 'tinfoil') {
      throw new Error('Model not found')
    }
    const { row, connection } = resolved
    return row?.origin === 'admin' && orgModelWireOf(connection.provider) !== wire ? wrongApiResponse() : resolved
  }

  /** What calls on an admin's connection go through: its key and URL, and the instrumented, SSRF-guarded fetch. */
  const readAdminUpstream = (connection: ModelCallConnection, wire: OrgModelUpstream['wire']) =>
    connection.origin === 'admin' ? readOrgUpstream(database, connection, wire, logger) : null
  const orgDeps = (provider: InferenceProvider) => ({
    fetchFn: createInferenceFetch({ provider, fetchFn, logger, nowFn }),
    dnsLookup: options.dnsLookup,
  })

  /**
   * How long the provider call may run. A deployment model's call keeps running after the client leaves, so its
   * usage still arrives; a call on an admin's connection also ends when the member stops or leaves.
   */
  const memberSignalFor = (connection: ModelCallConnection, memberSignal: AbortSignal) =>
    connection.origin === 'admin' ? memberSignal : undefined
  const callSignal = (connection: ModelCallConnection, memberSignal: AbortSignal) => {
    const tied = memberSignalFor(connection, memberSignal)
    return tied
      ? AbortSignal.any([tied, AbortSignal.timeout(providerCallDeadlineMs)])
      : AbortSignal.timeout(providerCallDeadlineMs)
  }

  /** Admit a direct request and return the ledger callbacks bound to its hold, or the rejection to send. */
  const admitDirectRequest = async ({
    identity,
    user,
    set,
    route,
    promptTokens,
    outputTokens,
    requestText,
    memberSignal,
  }: DirectAdmission) => {
    const { provider, model: internalName } = identity
    const admission = await admitManagedRequest({
      database,
      identity,
      user,
      usageLimits: { auth, database },
      set,
      maxCostNanoUsd: (price) => calculateMaxInferenceCost(price, promptTokens, outputTokens),
      logger,
    })
    if (admission instanceof Response) {
      return admission
    }
    const { eventId, price } = admission
    const callbacks = createUsageCallbacks({
      database,
      eventId,
      userId: user.id,
      price,
      telemetry: createUsageTelemetry({ eventId, logger, model: internalName, provider, route, transport: 'direct' }),
    })
    if (!memberSignal) {
      return {
        ...callbacks,
        observe: <Event extends RawMessageStreamEvent | ChatCompletionChunk>(events: EventStream<Event>) => events,
      }
    }
    // The admin's provider bills what it generated, so a call the member cut is charged an estimate of what
    // streamed, and released only when nothing did. Usage that already settled the hold is left alone.
    let delivered = false
    let streamed = ''
    return {
      ...callbacks,
      observe: <Event extends RawMessageStreamEvent | ChatCompletionChunk>(events: EventStream<Event>) =>
        mapEvents(events, (event) => {
          delivered = true
          streamed += streamedText(event)
          return event
        }),
      onEnd: async () => {
        if (!memberSignal.aborted) {
          return callbacks.onEnd()
        }
        if (!delivered) {
          return callbacks.release()
        }
        const promptTokens = estimateTokens(requestText)
        const completionTokens = estimateTokens(streamed)
        return callbacks.onUsage({
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        })
      },
    }
  }

  const app = new Elysia({
    prefix: '/chat',
  })
    .onError(safeErrorHandler)
    .decorate('inferenceRequestStartedAt', 0)
    .onRequest((ctx) => {
      // onRequest hooks become app-wide when plugins merge, so avoid timing unrelated routes.
      if (!ctx.request.url.includes('/chat/completions') && !ctx.request.url.includes('/chat/v1/messages')) {
        return
      }
      ctx.inferenceRequestStartedAt = nowFn()
    })

  return app
    .use(
      createMeteredRouteGuard({
        auth,
        database,
        cliDeviceRegistrationEnabled: settings.cliDeviceRegistrationEnabled,
        allowPersonalAccessTokens: true,
        rateLimit,
      }),
    )
    .post('/completions', async (ctx) => {
      const handlerStartedAt = nowFn()
      const bodyText = await ctx.request.text()
      const body = JSON.parse(bodyText)

      if (!body.stream) {
        throw new Error('Non-streaming requests are not supported')
      }

      const resolved = await resolveForWire(
        body.model,
        ctx.request.headers.get(inferenceModelIdHeader),
        ctx.user,
        'openai',
      )
      if (resolved instanceof Response) {
        return resolved
      }
      const { connection, identity, contextWindow, maxOutputTokens } = resolved
      const { provider, model: internalName } = identity
      const upstream = await readAdminUpstream(connection, 'openai')
      if (upstream instanceof Response) {
        return upstream
      }
      const requested = requestedOutputLimit(body)
      // A limit above the model's own is refused by the provider, so the upstream call gets the lower of the two.
      const outputTokens = requested ? Math.min(requested.tokens, maxOutputTokens) : maxOutputTokens
      const route = new URL(ctx.request.url).pathname
      const attemptTracker = createInferenceAttemptTracker()
      const recordLatency = createLatencyRecorder({
        attemptTracker,
        handlerStartedAt,
        headers: ctx.set.headers,
        logger,
        model: body.model,
        provider,
        requestStartedAt: ctx.inferenceRequestStartedAt,
        route,
      })

      const usageCallbacks = await admitDirectRequest({
        identity,
        user: ctx.user,
        set: ctx.set,
        route,
        promptTokens: maxPromptTokens(JSON.stringify(body), bodyText, contextWindow),
        outputTokens,
        requestText: bodyText,
        memberSignal: memberSignalFor(connection, ctx.request.signal),
      })
      if (usageCallbacks instanceof Response) {
        recordLatency(usageCallbacks.status, nowFn(), null)
        return usageCallbacks
      }
      const { client, messages } = await prepareOrReleaseHold(usageCallbacks, async () => ({
        client: upstream
          ? createOrgOpenAIClient(upstream, orgDeps(provider))
          : (await getClient(provider as ManagedDirectProvider)).client,
        messages: sanitizeMessageRoles(body.messages) as ChatCompletionMessageParam[],
      }))

      try {
        const completion = await runWithInferenceAttemptTracking(attemptTracker, () =>
          (client as PostHogOpenAI).chat.completions.create(
            {
              model: internalName,
              messages,
              tools: body.tools,
              tool_choice: body.tool_choice,
              stream: true,
              stream_options: { include_usage: true },
              ...(requested && { [requested.field]: outputTokens }),
              ...(!upstream &&
                isPostHogConfiguredFn() && {
                  posthogProperties: {
                    model_provider: provider,
                    model: internalName,
                    endpoint: '/chat/completions',
                    has_tools: !!body.tools,
                    temperature: body.temperature,
                  },
                }),
            },
            { signal: callSignal(connection, ctx.request.signal) },
          ),
        )
        const upstreamResolvedAt = nowFn()
        recordLatency(200, upstreamResolvedAt)

        const events = usageCallbacks.observe(completion)
        const stream = createSSEStreamFromCompletion(events, {
          ...usageCallbacks,
          onError: (error) => {
            captureInferenceErrorFn({
              provider,
              status: getErrorStatus(error),
              model: body.model,
              errorKind: classifyInferenceError(error),
              phase: 'stream',
            })
          },
        })

        // Merge rate-limit headers (set by middleware on ctx.set.headers) into the
        // streaming Response so clients can read them. Elysia skips ctx.set.headers
        // when the handler returns a raw Response.
        return new Response(upstream ? withBodyFreeError(stream) : stream, {
          headers: streamingResponseHeaders(ctx.set.headers),
        })
      } catch (error) {
        const status = getErrorStatus(error)
        recordLatency(status, nowFn())
        // Keep failures diagnosable using body-free structured metadata only. A member who left is no failure.
        if (!(upstream && ctx.request.signal.aborted)) {
          captureInferenceErrorFn({
            provider,
            status,
            model: body.model,
            errorKind: classifyInferenceError(error),
          })
        }
        if (error instanceof APIError && wasRefusedOnEveryAttempt(error, attemptTracker)) {
          await usageCallbacks.release()
        } else {
          await usageCallbacks.onEnd()
        }
        if (upstream && isOrgModelUpstreamError(error)) {
          return orgUpstreamFailureResponse(error)
        }
        if (!(error instanceof APIError)) {
          throw error
        }
        if (error instanceof APIConnectionTimeoutError) {
          logger?.info(
            { event: 'inference_connection_timeout', provider, model: internalName, route },
            'Connection timeout to inference provider',
          )
        } else if (error instanceof APIConnectionError) {
          logger?.info(
            { event: 'inference_connection_failed', provider, model: internalName, route },
            'Failed to connect to inference provider',
          )
        }
        ctx.set.status = status
        return createErrorResponse(getSafeErrorMessage(status))
      }
    })
    .post('/v1/messages', async (ctx) => {
      const handlerStartedAt = nowFn()
      const bodyText = await ctx.request.text()
      let requestBody: unknown
      try {
        requestBody = JSON.parse(bodyText)
      } catch {
        ctx.set.status = 400
        return createErrorResponse(getSafeErrorMessage(400))
      }
      const parsedBody = anthropicMessagesRequestSchema.safeParse(requestBody)
      if (!parsedBody.success) {
        ctx.set.status = 400
        return createErrorResponse(getSafeErrorMessage(400))
      }
      const body = parsedBody.data
      const resolved = await resolveForWire(
        body.model,
        ctx.request.headers.get(inferenceModelIdHeader),
        ctx.user,
        'anthropic',
      )
      if (resolved instanceof Response) {
        return resolved
      }
      const { connection, identity, contextWindow, maxOutputTokens } = resolved
      const { provider, model: internalName } = identity
      const upstreamTarget = await readAdminUpstream(connection, 'anthropic')
      if (upstreamTarget instanceof Response) {
        return upstreamTarget
      }
      const route = new URL(ctx.request.url).pathname
      const attemptTracker = createInferenceAttemptTracker()
      const recordLatency = createLatencyRecorder({
        attemptTracker,
        handlerStartedAt,
        headers: ctx.set.headers,
        logger,
        model: body.model,
        provider,
        requestStartedAt: ctx.inferenceRequestStartedAt,
        route,
      })

      const usageCallbacks = await admitDirectRequest({
        identity,
        user: ctx.user,
        set: ctx.set,
        route,
        promptTokens: maxPromptTokens(JSON.stringify(body), bodyText, contextWindow),
        // The provider refuses a `max_tokens` above the model's output limit, and that refusal releases the hold.
        outputTokens: Math.min(body.max_tokens, maxOutputTokens),
        requestText: bodyText,
        memberSignal: memberSignalFor(connection, ctx.request.signal),
      })
      if (usageCallbacks instanceof Response) {
        recordLatency(usageCallbacks.status, nowFn(), null)
        return usageCallbacks
      }
      const messagesClient = await prepareOrReleaseHold(usageCallbacks, async () =>
        upstreamTarget ? createOrgAnthropicClient(upstreamTarget, orgDeps(provider)) : getMessagesClient(),
      )
      /** Preserve generation telemetry without sending prompt, response, or provider error content. */
      const captureGeneration = (status: number, counts?: InferenceTokenCounts) => {
        if (!isPostHogConfiguredFn()) {
          return
        }
        invokeObserverSafely(() =>
          (options.posthogClient ?? getPostHogClient()).capture({
            event: '$ai_generation',
            properties: {
              model_provider: provider,
              model: internalName,
              endpoint: '/chat/v1/messages',
              has_tools: !!body.tools,
              $ai_provider: provider,
              $ai_model: internalName,
              $ai_latency: elapsedMs(handlerStartedAt, nowFn()) / 1000,
              $ai_http_status: status,
              $ai_is_error: status >= 400,
              ...(counts && { $ai_input_tokens: counts.promptTokens, $ai_output_tokens: counts.completionTokens }),
            },
          }),
        )
      }

      try {
        const upstreamBody = {
          model: internalName,
          messages: body.messages,
          max_tokens: body.max_tokens,
          stream: true,
          // Anthropic's request-level automatic caching: the API moves this breakpoint to the
          // last cacheable block each turn. It coexists with Pi's explicit per-block breakpoints.
          cache_control: { type: 'ephemeral' },
          system: body.system,
          tools: body.tools,
          thinking: body.thinking,
          output_config: body.output_config,
          tool_choice: body.tool_choice,
          stop_sequences: body.stop_sequences,
          // The schema passes the Anthropic-shaped fields through as `unknown`; the upstream API performs the remaining validation.
        } as MessageCreateParamsStreaming
        const upstream = await runWithInferenceAttemptTracking(attemptTracker, () =>
          messagesClient.messages.create(upstreamBody, { signal: callSignal(connection, ctx.request.signal) }),
        )
        const upstreamResolvedAt = nowFn()
        recordLatency(200, upstreamResolvedAt)

        const events = usageCallbacks.observe(upstream)
        const stream = createAnthropicSSEStream(events, {
          ...usageCallbacks,
          onUsage: async (counts) => {
            captureGeneration(200, counts)
            await usageCallbacks.onUsage(counts)
          },
          onError: (error) => {
            captureGeneration(getErrorStatus(error))
            captureInferenceErrorFn({
              provider,
              status: getErrorStatus(error),
              model: body.model,
              errorKind: classifyInferenceError(error),
              phase: 'stream',
            })
          },
        })
        return new Response(upstreamTarget ? withBodyFreeError(stream) : stream, {
          headers: streamingResponseHeaders(ctx.set.headers),
        })
      } catch (error) {
        const status = getErrorStatus(error)
        captureGeneration(status)
        recordLatency(status, nowFn())
        if (!(upstreamTarget && ctx.request.signal.aborted)) {
          captureInferenceErrorFn({
            provider,
            status,
            model: body.model,
            errorKind: classifyInferenceError(error),
          })
        }
        if (error instanceof AnthropicAPIError && wasRefusedOnEveryAttempt(error, attemptTracker)) {
          await usageCallbacks.release()
        } else {
          await usageCallbacks.onEnd()
        }
        if (upstreamTarget && isOrgModelUpstreamError(error)) {
          return orgUpstreamFailureResponse(error)
        }
        if (!(error instanceof AnthropicAPIError)) {
          throw error
        }
        ctx.set.status = status
        return createErrorResponse(getSafeErrorMessage(status))
      }
    })
}

/**
 * Legacy export for backward compatibility
 * @deprecated Use createInferenceRoutes instead
 */
export const createOpenAIRoutes = createInferenceRoutes
