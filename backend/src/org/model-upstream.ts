/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { classifyInferenceError } from '@/inference/error-kind'
import { withDeadline } from '@/utils/deadline'
import { maxPostgresInteger } from '@/db/limits'
import { readBoundedBytes } from '@/utils/request-body'
import Anthropic, {
  APIConnectionError as AnthropicConnectionError,
  APIError as AnthropicAPIError,
  APIUserAbortError as AnthropicUserAbortError,
} from '@anthropic-ai/sdk'
import type { OrgConnectionTestFailure, OrgCreatableProviderType } from '@shared/org-connections'
import { catalogRowSupportsImages } from '@shared/model-catalog'
import { maxOrgModelNameLength, maxOrgModelPriceUsdPerMTok, minOrgModelContextWindow } from '@shared/org-models'
import type { OrgModelCatalogResult, OrgModelTestResult, OrgModelWire } from '@shared/org-models'
import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from 'openai'
import { z } from 'zod'
import { isToolRejectionStatus, needsToolRejectionConfirmation } from '@shared/model-tool-probe'
import {
  createOrgUpstreamFetch,
  orgProviderUrlRules,
  isOrgUpstreamBlocked,
  logTestFailure,
  orgProviderCredentialHeaders,
  orgUpstreamStatusFailure,
  orgUpstreamUrl,
  type OrgUpstreamDeps,
} from './upstream'

/*
 * Calls from the backend to an org model's provider, with the org's key: the catalog, "Test model"
 * and inference. Each goes through `createOrgUpstreamFetch` (no redirects, the SSRF guard), and every
 * request carries the headers its wire needs and exactly one credential, the org's. The Tinfoil catalog
 * is the exception: it goes through the attested transport and needs no key.
 */

type Wire = OrgModelWire

/** Where a model's calls go: its connection's stored URL, with the key bound to it, if any. */
export type OrgModelUpstream = {
  wire: Wire
  url: string
  key: string | null
  /** An attested transport (Tinfoil) that replaces the SSRF-guarded fetch; its URL is the enclave's, not an admin's. */
  sealedFetch?: typeof fetch
}

/** The request headers each wire's SDK needs. `x-stainless-*` passes on both; credentials never do. */
const wireHeaders: Record<Wire, ReadonlySet<string>> = {
  openai: new Set(['accept', 'content-type', 'user-agent']),
  anthropic: new Set(['accept', 'content-type', 'user-agent', 'anthropic-version', 'anthropic-beta']),
}

const isWireHeader = (wire: Wire, name: string) => wireHeaders[wire].has(name) || name.startsWith('x-stainless-')

/** The one credential a call carries, in the header its wire expects. None for a keyless connection. */
const credentialHeaders = ({ wire, key }: OrgModelUpstream): Record<string, string> =>
  key === null ? {} : orgProviderCredentialHeaders[wire === 'anthropic' ? 'anthropic' : 'openai'](key)

/**
 * What a call sends: the headers its wire allows, so no credential the SDK built goes out (both SDKs
 * merge `*_CUSTOM_HEADERS` from the server's environment, which could carry one), then the org's own.
 */
export const orgModelHeaders = (upstream: OrgModelUpstream, headers: HeadersInit | undefined) => {
  const outbound = new Headers(
    [...new Headers(headers)].filter(([name]) => isWireHeader(upstream.wire, name.toLowerCase())),
  )
  for (const [name, value] of Object.entries(credentialHeaders(upstream))) {
    outbound.set(name, value)
  }
  return outbound
}

/**
 * `fetchFn` with each call's headers rebuilt by `orgModelHeaders`: the wire's own headers and the one credential
 * for `key`. Every SDK client that sends a key to a URL an admin chose goes through it.
 */
export const withWireHeaders = (fetchFn: typeof fetch, upstream: Omit<OrgModelUpstream, 'url'>): typeof fetch =>
  Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      fetchFn(input, { ...init, headers: orgModelHeaders({ ...upstream, url: '' }, init?.headers) }),
    { preconnect: fetchFn.preconnect },
  )

/**
 * The OpenAI SDK options it would otherwise read from the server's env: `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and
 * `OPENAI_ADMIN_KEY` (which would replace the key), and `OPENAI_LOG`. `OPENAI_CUSTOM_HEADERS` has no option, so
 * `withWireHeaders` drops what it adds.
 */
export const openAIEnvDefaultsOff = { organization: null, project: null, adminAPIKey: null, logLevel: 'off' } as const

/**
 * The Anthropic SDK options it would otherwise read from the server's env: `ANTHROPIC_AUTH_TOKEN` and
 * `ANTHROPIC_LOG`. `ANTHROPIC_CUSTOM_HEADERS` has no option, so `withWireHeaders` drops what it adds.
 */
export const anthropicEnvDefaultsOff = { authToken: null, logLevel: 'off' } as const

/**
 * The most of a provider's error body the SDK gets to read. The body is only classified, never
 * passed on, and a few KB carry every error code a provider sends.
 */
const maxErrorBodyBytes = 8_192

/** An error reply cut to its first `maxErrorBodyBytes`, so a hostile provider can't make the server read a huge one. */
const withCappedErrorBody = async (response: Response): Promise<Response> => {
  if (response.ok || !response.body) {
    return response
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  const state = { total: 0 }
  // A read that fails part-way keeps what came, so the status still classifies the failure.
  const read = () => reader.read().catch(() => ({ done: true as const, value: undefined }))
  while (state.total < maxErrorBodyBytes) {
    const { done, value } = await read()
    if (done) {
      break
    }
    chunks.push(value)
    state.total += value.byteLength
  }
  await reader.cancel().catch(() => undefined)
  const body = new Uint8Array(Bun.concatArrayBuffers(chunks)).slice(0, maxErrorBodyBytes)
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** `text` without its SSE `event:` lines. */
const stripEventLines = (text: string) =>
  text
    .split('\n')
    .filter((line) => !line.startsWith('event:'))
    .join('\n')

/**
 * An OpenAI-wire stream without its SSE `event:` lines. Chat Completions never sends one, and the
 * OpenAI SDK prints a malformed event named `thread.*` with a bare `console.error`, whatever its
 * log level.
 */
const withoutEventLines = (response: Response): Response => {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    return response
  }
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  // A line can end in the next chunk, so the tail after the last newline waits for it.
  const state = { pending: '' }
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        const text = state.pending + decoder.decode(chunk, { stream: true })
        const complete = text.lastIndexOf('\n') + 1
        state.pending = text.slice(complete)
        controller.enqueue(encoder.encode(stripEventLines(text.slice(0, complete))))
      },
      flush: (controller) => {
        const rest = state.pending + decoder.decode()
        if (rest) {
          controller.enqueue(encoder.encode(stripEventLines(rest)))
        }
      },
    }),
  )
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** The org fetch with this model's headers on every request, error bodies capped, and OpenAI-wire `event:` lines dropped. */
const createOrgModelFetch = (upstream: OrgModelUpstream, deps: OrgUpstreamDeps): typeof fetch => {
  const orgFetch = upstream.sealedFetch ?? createOrgUpstreamFetch(deps, orgProviderUrlRules().pin)
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await withCappedErrorBody(
        await orgFetch(input, { ...init, headers: orgModelHeaders(upstream, init?.headers) }),
      )
      return upstream.wire === 'openai' ? withoutEventLines(response) : response
    },
    { preconnect: orgFetch.preconnect },
  )
}

/** No SDK retries: the app retries a 429 or 5xx itself, and a refused address must not be tried again. */
const maxRetries = 0

/**
 * An OpenAI SDK client for one call. Never cached, so the key lives no longer than the call. The
 * options the SDK would read from the server's environment are all set, `logLevel` included: the
 * SDK's own log prints a malformed event as it came, and `OPENAI_LOG=debug` every request. Its one
 * log that ignores the level, a malformed `thread.*` event, can't happen: the fetch drops `event:`
 * lines. The fetch sends only the org's key.
 */
export const createOrgOpenAIClient = (upstream: OrgModelUpstream, deps: OrgUpstreamDeps = {}) =>
  new OpenAI({
    // The SDK refuses an empty key; the fetch drops the header it makes from this one.
    apiKey: upstream.key ?? 'no-key',
    ...openAIEnvDefaultsOff,
    baseURL: upstream.url,
    fetch: createOrgModelFetch(upstream, deps),
    maxRetries,
  })

/**
 * An Anthropic SDK client for one call. Never cached. `authToken` is null so `ANTHROPIC_AUTH_TOKEN`
 * is never read, and `logLevel` is off so `ANTHROPIC_LOG` is never read either. The key is `''`
 * for a keyless connection: `undefined` would open the SDK's credential chain.
 */
export const createOrgAnthropicClient = (upstream: OrgModelUpstream, deps: OrgUpstreamDeps = {}) =>
  new Anthropic({
    apiKey: upstream.key ?? '',
    ...anthropicEnvDefaultsOff,
    baseURL: upstream.url,
    fetch: createOrgModelFetch(upstream, deps),
    maxRetries,
  })

/** Whether an error is one a provider call can end with, as opposed to a bug in this code. */
export const isOrgModelUpstreamError = (error: unknown): error is Error =>
  error instanceof APIError || error instanceof AnthropicAPIError

const upstreamStatus = (error: unknown): number | undefined =>
  error instanceof APIError || error instanceof AnthropicAPIError ? error.status : undefined

/** Why an org model call failed: a test's reasons, plus a request the provider refused as too long or invalid. */
export type OrgModelUpstreamFailure = OrgConnectionTestFailure | 'context_length' | 'rejected'

/** The SDKs wrap anything the fetch throws in a connection error, with the original as its `cause`. */
const fetchFailure = (error: unknown) => (error instanceof Error ? error.cause : undefined)

/**
 * The body-free category of a failed call. A stop or deadline before the reply is `connection`, and
 * a redirect or blocked address is `blocked`, read from the fetch's own error.
 */
export const classifyOrgModelFailure = (error: unknown): OrgModelUpstreamFailure => {
  if (error instanceof APIUserAbortError || error instanceof AnthropicUserAbortError) {
    return 'connection'
  }
  if (error instanceof APIConnectionError || error instanceof AnthropicConnectionError) {
    return isOrgUpstreamBlocked(fetchFailure(error)) ? 'blocked' : 'connection'
  }
  const status = upstreamStatus(error)
  if (status === 401 || status === 403) {
    return 'auth'
  }
  if (status === 404) {
    return 'not_found'
  }
  if (status === 429) {
    return 'rate_limit'
  }
  // A request timeout says nothing against the request itself: it is worth a retry.
  if (status === 408) {
    return 'connection'
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return classifyInferenceError(error) === 'context_length' ? 'context_length' : 'rejected'
  }
  // A 5xx, or an error event inside the stream ("overloaded"), which carries no status of its own.
  return 'upstream_error'
}

/** What failed, for a log line: the fetch's own error rather than the SDK's wrapper. */
export const failedError = (error: unknown): unknown => {
  const cause = fetchFailure(error)
  return cause instanceof Error ? cause : error
}

/** The class of what failed, for a log line. Never its message, which can quote the URL or the body. */
export const failureName = (error: unknown): string => {
  const failed = failedError(error)
  return failed instanceof Error ? failed.constructor.name : typeof failed
}

/** The same deadline as a connection test. */
const catalogTimeoutMs = 15_000
/** OpenRouter's full list, the largest a provider sends, is well under 1 MB. */
const maxCatalogBytes = 2_000_000

/** Each provider's model list. Anthropic's default page is 20; 1000 is its documented maximum. */
const catalogPaths: Record<OrgCreatableProviderType, string> = {
  openai: '/models',
  fireworks: '/models',
  custom: '/models',
  openrouter: '/models/user',
  anthropic: '/v1/models?limit=1000',
}

const catalogSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string().optional(),
      display_name: z.string().optional(),
      architecture: z.object({ input_modalities: z.array(z.string()).optional() }).optional(),
    }),
  ),
})

/** Read a catalog reply of at most 2 MB, or null when it is larger or not a model list in `schema`'s shape. */
const readCatalog = async <Row>(response: Response, schema: z.ZodType<{ data: Row[] }>): Promise<Row[] | null> => {
  const bytes = await readBoundedBytes(response, maxCatalogBytes)
  if (!bytes) {
    return null
  }
  try {
    const parsed = schema.safeParse(JSON.parse(new TextDecoder().decode(bytes)))
    return parsed.success ? parsed.data.data : null
  } catch {
    return null
  }
}

/** The models a connection's provider lists, by id, read with the org's key. The reply is never the provider's body. */
export const fetchOrgModelCatalog = async (
  { provider, url, key }: { provider: OrgCreatableProviderType; url: string; key: string | null },
  deps: OrgUpstreamDeps = {},
): Promise<OrgModelCatalogResult> => {
  const orgFetch = createOrgUpstreamFetch(deps, orgProviderUrlRules().pin)
  const read = async () => {
    try {
      return await withDeadline(catalogTimeoutMs, async (signal) => {
        const response = await orgFetch(orgUpstreamUrl(url, catalogPaths[provider]), {
          headers: key ? orgProviderCredentialHeaders[provider](key) : {},
          signal,
        })
        if (!response.ok) {
          await response.body?.cancel()
          return orgUpstreamStatusFailure(response.status) ?? 'upstream_error'
        }
        return (await readCatalog(response, catalogSchema)) ?? 'upstream_error'
      })
    } catch (error) {
      const reason = isOrgUpstreamBlocked(error) ? 'blocked' : 'connection'
      logTestFailure('model-catalog', reason, failedError(error))
      return reason
    }
  }
  const rows = await read()
  if (typeof rows === 'string') {
    return { ok: false, reason: rows }
  }
  const items = rows
    .map((row) => ({ id: row.id, name: row.name ?? row.display_name, supportsImages: catalogRowSupportsImages(row) }))
    .sort((left, right) => left.id.localeCompare(right.id))
  return { ok: true, items }
}

const confidentialCatalogRowSchema = z.object({
  id: z.string().min(1).max(255),
  name: z.string().min(1).max(maxOrgModelNameLength).optional(),
  type: z.string().optional(),
  deprecated: z.boolean().optional(),
  multimodal: z.boolean().optional(),
  context_window: z.number().int().min(minOrgModelContextWindow).max(maxPostgresInteger).optional(),
  pricing: z
    .object({
      inputTokenPricePer1M: z.number().min(0).max(maxOrgModelPriceUsdPerMTok),
      outputTokenPricePer1M: z.number().min(0).max(maxOrgModelPriceUsdPerMTok),
      cachedInputTokenPricePer1M: z.number().min(0).max(maxOrgModelPriceUsdPerMTok).optional(),
    })
    .optional(),
})

/** Rows are parsed one by one, so a malformed or out-of-range one drops itself, not the list. */
const confidentialCatalogSchema = z.object({ data: z.array(z.unknown()) })

/** Reject as soon as `signal` aborts, which the attestation `work` awaits does not watch itself. */
const untilAborted = <T>(signal: AbortSignal, work: Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) {
      return onAbort()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })

/**
 * The chat models a Tinfoil enclave serves, listed through its attested transport. Listing needs no key.
 * Attestation runs inside the deadline, so a failed or slow one reads as a connection failure. A row that is
 * not a current chat model, or whose values are malformed or out of range, is left out.
 */
export const fetchConfidentialModelCatalog = async (
  getTransport: () => Promise<{ fetch: typeof fetch; baseURL: string }>,
  timeoutMs = catalogTimeoutMs,
): Promise<OrgModelCatalogResult> => {
  const read = async () => {
    try {
      return await withDeadline(timeoutMs, async (signal) => {
        const transport = await untilAborted(signal, getTransport())
        const response = await transport.fetch(`${transport.baseURL.replace(/\/$/, '')}/models`, { signal })
        if (!response.ok) {
          await response.body?.cancel()
          return orgUpstreamStatusFailure(response.status) ?? 'upstream_error'
        }
        return (await readCatalog(response, confidentialCatalogSchema)) ?? 'upstream_error'
      })
    } catch (error) {
      logTestFailure('model-catalog', 'connection', failedError(error))
      return 'connection'
    }
  }
  const rows = await read()
  if (typeof rows === 'string') {
    if (rows !== 'connection') {
      logTestFailure('model-catalog', rows, new Error(`The enclave's model list failed: ${rows}`))
    }
    return { ok: false, reason: rows }
  }
  const items = rows
    .flatMap((raw) => {
      const parsed = confidentialCatalogRowSchema.safeParse(raw)
      return parsed.success ? [parsed.data] : []
    })
    .filter((row) => row.type === 'chat' && !row.deprecated)
    .map((row) => ({
      id: row.id,
      ...(row.name && { name: row.name }),
      ...(row.multimodal !== undefined && { supportsImages: row.multimodal }),
      ...(row.context_window && { contextWindow: row.context_window }),
      ...(row.pricing && {
        prices: {
          input: row.pricing.inputTokenPricePer1M,
          output: row.pricing.outputTokenPricePer1M,
          cacheRead: row.pricing.cachedInputTokenPricePer1M ?? null,
        },
      }),
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
  return { ok: true, items }
}

/** Twice the member probe's: a request with tools, maybe one without, maybe one more with them. */
const testTimeoutMs = 20_000
const testPrompt = 'Reply with OK.'
/** Anthropic needs a cap. The OpenAI wire sends none (reasoning models refuse `max_tokens`) and stops reading at the first content. */
const anthropicTestMaxTokens = 16
const testToolName = 'get_current_time'
const testToolDescription = 'Returns the current time.'

/** A test stream that opened, then ended with nothing in it. */
class OrgModelTestNoAnswerError extends Error {
  constructor() {
    super('The model answered with nothing')
    this.name = 'OrgModelTestNoAnswerError'
  }
}

/** A test stream that opened, then sent nothing before the deadline. */
class OrgModelTestStalledError extends Error {
  constructor() {
    super('The model stalled')
    this.name = 'OrgModelTestStalledError'
  }
}

/**
 * Send one small streamed request and read it to its first content. `onOpen` runs once the provider
 * has answered, so the caller can tell a provider's fault from a bug here. A stream that ends with
 * no content throws `OrgModelTestNoAnswerError`, and one that stalls to the deadline
 * `OrgModelTestStalledError`.
 */
const sendTestRequest = async (
  upstream: OrgModelUpstream,
  model: string,
  {
    withTools,
    signal,
    onOpen,
    deps,
  }: { withTools: boolean; signal: AbortSignal; onOpen: () => void; deps: OrgUpstreamDeps },
) => {
  const messages = [{ role: 'user' as const, content: testPrompt }]
  if (upstream.wire === 'anthropic') {
    const stream = await createOrgAnthropicClient(upstream, deps).messages.create(
      {
        model,
        max_tokens: anthropicTestMaxTokens,
        stream: true,
        messages,
        ...(withTools && {
          tools: [{ name: testToolName, description: testToolDescription, input_schema: { type: 'object' } }],
        }),
      },
      { signal },
    )
    onOpen()
    for await (const event of stream) {
      if (event.type === 'content_block_start') {
        return
      }
    }
    throw signal.aborted ? new OrgModelTestStalledError() : new OrgModelTestNoAnswerError()
  }
  const stream = await createOrgOpenAIClient(upstream, deps).chat.completions.create(
    {
      model,
      stream: true,
      messages,
      ...(withTools && {
        tools: [
          {
            type: 'function',
            function: {
              name: testToolName,
              description: testToolDescription,
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      }),
    },
    { signal },
  )
  onOpen()
  // Leaving the loop aborts the request, so the model stops at its first content.
  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta
    if (delta?.content || delta?.tool_calls) {
      return
    }
  }
  throw new OrgModelTestNoAnswerError()
}

/** Whether a refused tools request is worth sending again without tools, by the member probe's rule. */
const isToolRejectionCandidate = (error: unknown) => isToolRejectionStatus(upstreamStatus(error))

/**
 * Check a model answers, and whether it takes tools: a request with one tool, and when the provider
 * refuses it, one without, as the member's own probe does. A 5xx with tools needs a second refusal
 * to count as "unsupported". Once a request has opened, anything that ends it (a malformed event, a
 * reset, no content before the end or the deadline) is the provider's failure; before that, an error
 * that is no provider's is a bug here, and is thrown. A failure is logged and returned body-free.
 */
export const testOrgModelUpstream = async (
  upstream: OrgModelUpstream,
  model: string,
  deps: OrgUpstreamDeps = {},
): Promise<OrgModelTestResult> => {
  const state = { opened: false }
  try {
    const toolSupport = await withDeadline(testTimeoutMs, async (signal) => {
      const send = (withTools: boolean) =>
        sendTestRequest(upstream, model, {
          withTools,
          signal,
          deps,
          onOpen: () => {
            state.opened = true
          },
        })
      try {
        await send(true)
        return 'supported' as const
      } catch (error) {
        if (!isToolRejectionCandidate(error)) {
          throw error
        }
        await send(false)
        if (!needsToolRejectionConfirmation(upstreamStatus(error))) {
          return 'unsupported' as const
        }
        try {
          await send(true)
          return 'supported' as const
        } catch (confirmation) {
          if (!isToolRejectionCandidate(confirmation)) {
            throw confirmation
          }
          return 'unsupported' as const
        }
      }
    })
    return { ok: true, toolSupport }
  } catch (error) {
    if (!state.opened && !isOrgModelUpstreamError(error)) {
      throw error
    }
    const failure = isOrgModelUpstreamError(error)
      ? classifyOrgModelFailure(error)
      : error instanceof OrgModelTestStalledError
        ? 'connection'
        : 'upstream_error'
    const reason = failure === 'context_length' || failure === 'rejected' ? 'upstream_error' : failure
    logTestFailure('model-test', reason, failedError(error))
    return { ok: false, reason }
  }
}
