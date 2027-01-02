/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { HandleError, HandleErrorCode } from '@/types/handle-errors'
import { attestationFailedMessage } from '@shared/agent-core/attestation-errors'
import { contextWindowTooSmallMarker } from '@shared/agent-core/compaction-errors'
import { usageLimitRefusal } from '@shared/usage-limits'
import { tinfoilUpstreamIdleTimeoutMessage, tinfoilUpstreamTimeoutMessage } from '@shared/tinfoil-proxy'
import { z } from 'zod'
import { orgModelErrorCodes, orgModelSetupErrorCodes, type OrgModelErrorCode } from '@shared/org-model-errors'

const chatErrorKinds = [
  'attestation',
  'timeout',
  'rate-limit',
  'provider',
  'network',
  'connection-lost',
  'tools-unsupported',
  'context-too-small',
  'agent-unavailable',
  'output-limit',
  'model-unavailable',
  'model-setup',
] as const
export type ChatErrorKind = (typeof chatErrorKinds)[number]
const inferenceQuotaWindowSchema = z.enum(['5h', '7d', 'month'])
export type InferenceQuotaWindow = z.infer<typeof inferenceQuotaWindowSchema>
const inferenceQuotaErrorSchema = z.object({
  code: z.literal('INFERENCE_QUOTA_EXCEEDED'),
  window: inferenceQuotaWindowSchema,
})
const usageLimitRefusalSchema = z.object({
  code: z.literal(usageLimitRefusal.code),
  window: z.literal(usageLimitRefusal.window),
})
const usageLimitRefusalErrorSchema = z.object({ data: usageLimitRefusalSchema })
const inferenceQuotaResponseSchema = z.object({ error: inferenceQuotaErrorSchema })
// pi-ai flattens the body to its inner error; the Anthropic SDK keeps `{ error: { code } }` after the status.
const directInferenceQuotaSchema = z.union([
  inferenceQuotaErrorSchema,
  inferenceQuotaResponseSchema.transform(({ error }) => error),
])
const orgModelCodeSchema = z.object({ code: z.enum(orgModelErrorCodes) })
// pi-ai flattens the body to its inner error; other transports keep `{ error: { code } }`.
const orgModelErrorSchema = z.union([
  orgModelCodeSchema.transform(({ code }) => code),
  z.object({ error: orgModelCodeSchema }).transform(({ error }) => error.code),
])
const serializedErrorSchema = z.object({ error: z.string() })
const agentErrorBodySchema = z.object({ error: z.object({ code: z.string() }) })
const toolParameterErrorSchema = z.object({ param: z.literal('tools') })
const toolParameterResponseSchema = z.union([toolParameterErrorSchema, z.object({ error: toolParameterErrorSchema })])

const isChatErrorKind = (value: unknown): value is ChatErrorKind => chatErrorKinds.includes(value as ChatErrorKind)

/**
 * The coded bodies an error can carry, parsed: its message after a leading status (`429 {…}`, as
 * pi-ai flattens a response), and the inner body of a serialized `{ error }`. Each reader runs its
 * own schema over them.
 */
const errorBodies = (error: Error): { direct: unknown; nested: unknown } => {
  const bodyStart = error.message.indexOf('{')
  const serializedError = serializedErrorSchema.safeParse(parseJson(error.message))
  return {
    direct: bodyStart > 0 ? parseJson(error.message.slice(bodyStart)) : undefined,
    nested: serializedError.success ? parseJson(serializedError.data.error) : undefined,
  }
}

const parseJson = (str: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(str)
  } catch {
    return undefined
  }
}
const providerErrorNames = new Set(['KeyConfigMismatchError', 'ProtocolError', 'DecryptionError'])
const timeoutMarkers = [tinfoilUpstreamTimeoutMessage, tinfoilUpstreamIdleTimeoutMessage]
/** How the Tinfoil SDK starts every trust failure's message; Pi keeps only the text of an error raised mid-stream. */
const attestationMessagePrefix = 'attestation error: '
const networkErrorMarkers = ['failed to fetch', 'load failed', 'networkerror']

/** Names for tool support as a whole. Singular `tool` is left out so one named tool
 *  doesn't read as all tools; snake_case options like `tool_choice` fail the word boundaries. */
const toolSupportTermPattern = String.raw`(?:tools|tool use|tool calling|function calling)`

/**
 * Provider messages for "this model can't take a request with tools". Each
 * provider rejects with its own status (Ollama and vLLM 400, OpenRouter 404,
 * llama.cpp 500), so the wording is the only common signal. Matched by sentence
 * shape rather than exact text, so a reworded or new provider message still
 * classifies; anything that merely mentions tools does not.
 */
const toolSupportRejectionPatterns = [
  // "does not support tools" (Ollama), "does not support Function Calling" (DeepSeek)
  new RegExp(String.raw`\b(?:does not|doesn't|do not) support\s+${toolSupportTermPattern}\b`, 'i'),
  // "'tools' is not supported" (OpenAI), "tool calling is not supported" (Groq),
  // "Function calling is not enabled" and "… is unsupported" (Gemini),
  // "'tools' functionality not supported." (the AI SDK's own client-side refusal)
  new RegExp(
    String.raw`\b${toolSupportTermPattern}\b['"]?(?: functionality)?\s+(?:(?:is|are)\s+)?(?:not (?:supported|enabled)|unsupported)`,
    'i',
  ),
  // A server started without tool support: "tools param requires --jinja" (llama.cpp),
  // "tool choice requires --enable-auto-tool-choice" (vLLM)
  /\b(?:tools param|tool choice) requires --/i,
  // OpenRouter, when none of a model's providers accepts tools
  /\bno endpoints found that support tool use\b/i,
]

/** Whether a provider error message says the model rejected the request's tools. */
const isToolSupportRejectionMessage = (message: string): boolean =>
  toolSupportRejectionPatterns.some((pattern) => pattern.test(message))

type ErrorClassificationFields = {
  name?: string
  status?: number
  message?: string
}

const firstNumber = (...values: unknown[]): number | undefined =>
  values.find((value): value is number => typeof value === 'number')

const firstString = (...values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string')

const getPiErrorStatusCode = (message: string): number | undefined => {
  const jsonBodyMatch = message.match(/^(\d{3})\s+((?:\{|\[)[\s\S]*)$/)
  const match =
    message.match(/^(\d{3}):\s/) ??
    message.match(/^[^(]*\((\d{3})\):/) ??
    (jsonBodyMatch && parseJson(jsonBodyMatch[2]) !== undefined ? jsonBodyMatch : null)
  const status = match ? Number(match[1]) : undefined
  return status !== undefined && status >= 400 && status <= 599 ? status : undefined
}

/** Normalize raw error fields used by chat error classification. */
const getErrorClassificationFields = (error: unknown): ErrorClassificationFields => {
  if (typeof error === 'string') {
    return { message: error }
  }
  if (typeof error !== 'object' || error === null) {
    return {}
  }

  const value = error as Record<string, unknown>
  const response = (value.response ?? {}) as Record<string, unknown>
  return {
    name: getErrorName(value),
    status: firstNumber(value.status, value.statusCode, response.status),
    message: firstString(value.responseBody, value.message),
  }
}

/**
 * The error `Response` an agent adapter hands the AI SDK in place of a stream:
 * `{ error, status, kind }`, which `DefaultChatTransport` throws as the error
 * message and the chat error UI parses back (`getChatErrorKind`,
 * `getInferenceQuotaWindow`, and the `isAgent*Error` helpers).
 */
export const createChatErrorResponse = (
  message: string,
  status: number | undefined,
  kind: ChatErrorKind | undefined,
): Response =>
  new Response(JSON.stringify({ error: message, status, kind }), {
    status: status ?? 500,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * The error a send or connection gets when its agent was disabled or deleted
 * after the chat picked it. Serialized like {@link createChatErrorResponse};
 * the 4xx status keeps the chat from retrying it on its own.
 */
export const createAgentUnavailableError = (agentId: string): Error =>
  new Error(
    JSON.stringify({ error: `Agent ${agentId} is disabled or deleted`, status: 410, kind: 'agent-unavailable' }),
  )

/**
 * Classify a raw pipeline error into a stable user-facing chat error kind.
 * Classification uses normalized error names, SDK categories, HTTP status, and message.
 */
export const classifyErrorKind = (error: unknown): ChatErrorKind | undefined => {
  const { name, status: structuredStatus, message } = getErrorClassificationFields(error)
  const status = structuredStatus ?? (message ? getPiErrorStatusCode(message) : undefined)
  const normalizedMessage = message?.toLowerCase()
  const isContentRejectionStatus = status === 400 || status === 422

  if (name === 'TinfoilAttestationTimeoutError' || name === 'TrustedRouterAttestationTimeoutError') {
    return 'timeout'
  }
  if (
    name === 'TinfoilAttestationError' ||
    name === 'TrustedRouterAttestationError' ||
    name === 'AttestationError' ||
    message === attestationFailedMessage ||
    message?.startsWith(attestationMessagePrefix) ||
    (typeof error === 'object' && error !== null && 'category' in error && error.category === 'attestation')
  ) {
    return 'attestation'
  }
  if (status === 429) {
    return 'rate-limit'
  }
  if (status === 408 || (normalizedMessage && timeoutMarkers.some((marker) => normalizedMessage.includes(marker)))) {
    return 'timeout'
  }
  // Ahead of `provider`, which would claim its 400 or 500; a 404 matches nothing else.
  if (message && isToolSupportRejectionMessage(message)) {
    return 'tools-unsupported'
  }
  if (message?.includes(contextWindowTooSmallMarker)) {
    return 'context-too-small'
  }
  // ChatErrorKind has no content-rejection bucket, so use its existing provider class.
  if ((name && providerErrorNames.has(name)) || isContentRejectionStatus || (status !== undefined && status >= 500)) {
    return 'provider'
  }
  if (
    (typeof error === 'object' && error !== null && 'category' in error && error.category === 'network') ||
    (name === 'TypeError' &&
      normalizedMessage &&
      networkErrorMarkers.some((marker) => normalizedMessage.includes(marker)))
  ) {
    return 'network'
  }
  return undefined
}

/**
 * The backend's code for a refused org model call, `ORG_…`: sent as the body itself
 * (`502 {…}`, as pi-ai flattens it) or serialized inside `{ error, status }`. Undefined for any other error.
 */
const getOrgModelErrorCode = (error: Error): OrgModelErrorCode | undefined => {
  const { direct, nested } = errorBodies(error)
  const fromDirect = orgModelErrorSchema.safeParse(direct)
  if (fromDirect.success) {
    return fromDirect.data
  }
  const fromNested = orgModelErrorSchema.safeParse(nested)
  return fromNested.success ? fromNested.data : undefined
}

/**
 * The chat error kind of an org model refusal the app names itself: one gone (`model-unavailable`),
 * or one only an admin can fix (`model-setup`). Undefined for the rest, which the usual rules read:
 * a rejected request is a 422 and gets the member's own copy, a provider that is down a retried
 * provider error.
 */
const orgModelErrorKind = (error: Error): ChatErrorKind | undefined => {
  const code = getOrgModelErrorCode(error)
  if (code === 'ORG_MODEL_UNAVAILABLE') {
    return 'model-unavailable'
  }
  return code && orgModelSetupErrorCodes.includes(code) ? 'model-setup' : undefined
}

/**
 * Read a serialized chat error kind, falling back to legacy status/message
 * classification when older payloads do not carry one.
 */
export const getChatErrorKind = (error?: Error | null): ChatErrorKind | undefined => {
  if (!error?.message) {
    return undefined
  }
  // Before any status rule: most org refusals are 502s, which would read as a retried provider error.
  const orgKind = orgModelErrorKind(error)
  if (orgKind) {
    return orgKind
  }

  const parsed = parseJson(error.message)
  if (!parsed) {
    return classifyErrorKind(error)
  }
  if (isChatErrorKind(parsed.kind)) {
    return parsed.kind
  }

  return classifyErrorKind({
    status: firstNumber(parsed.status, parsed.statusCode),
    message: firstString(parsed.error),
  })
}

/**
 * Whether the model rejected the turn because it can't take tools. Identical
 * input fails again until tools are turned off for the model, so it is neither
 * retried nor treated as an attachment problem.
 */
export const isToolSupportRejectionError = (error?: Error | null): boolean =>
  getChatErrorKind(error) === 'tools-unsupported'

/**
 * Whether the built-in agent refused the turn because the model's context window
 * leaves no room beside its instructions and tools. Identical input fails again
 * until the user turns tools off or picks a larger model.
 */
export const isContextWindowTooSmallError = (error?: Error | null): boolean =>
  getChatErrorKind(error) === 'context-too-small'

/** Return an error-like value's string name, when present. */
export const getErrorName = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return undefined
  }
  return typeof error.name === 'string' ? error.name : undefined
}

/** Check whether an error represents a rate-limit (HTTP 429) response. */
export const isRateLimitError = (error?: Error | null): boolean => {
  if (!error?.message) {
    return false
  }

  // aiFetchStreamingResponse serializes errors as {"error":"...","status":429}
  // DefaultChatTransport may use {"error":"...","statusCode":429}
  const parsed = parseJson(error.message)
  if (parsed?.status === 429 || parsed?.statusCode === 429 || getPiErrorStatusCode(error.message) === 429) {
    return true
  }

  return error.message.toLowerCase().includes('too many requests')
}

/**
 * Extract an HTTP status code from a serialized stream/transport error, if one
 * is present. The frontend serializes API errors as `{"error":...,"status":N}`
 * (see `aiFetchStreamingResponse`). The Pi path instead flattens errors to text
 * through pi-ai's `formatProviderError`, using either `"<status>: <body>"` or
 * `"<prefix> (<status>): <message>"`. Direct managed inference errors may use
 * `"<status> <JSON body>"` instead.
 */
export const getErrorStatusCode = (error?: Error | null): number | undefined => {
  if (!error?.message) {
    return undefined
  }
  const parsed = parseJson(error.message)
  return firstNumber(parsed?.status, parsed?.statusCode) ?? getPiErrorStatusCode(error.message)
}

/** Extract the window from a known managed-inference quota rejection. */
export const getInferenceQuotaWindow = (error?: Error | null): InferenceQuotaWindow | undefined => {
  if (!error?.message || getErrorStatusCode(error) !== 429) {
    return undefined
  }

  const { direct, nested } = errorBodies(error)
  const directQuotaError = directInferenceQuotaSchema.safeParse(direct)
  if (directQuotaError.success) {
    return directQuotaError.data.window
  }
  const nestedQuotaError = inferenceQuotaResponseSchema.safeParse(nested)
  return nestedQuotaError.success ? nestedQuotaError.data.error.window : undefined
}

/**
 * The error message of a turn an agent socket refused over the monthly usage limit: the serialized 429 quota
 * error the managed path produces, so `getInferenceQuotaWindow` reads 'month' from it.
 */
export const usageLimitErrorMessage = JSON.stringify({
  error: JSON.stringify({ error: usageLimitRefusal }),
  status: 429,
  kind: 'rate-limit',
})

/** Whether a JSON-RPC error from an agent socket is the monthly usage-limit refusal, which carries it in `data`. */
export const isUsageLimitRefusal = (error: unknown): boolean => usageLimitRefusalErrorSchema.safeParse(error).success

/**
 * Whether the hosted agent refused the turn because the user's previous reply is
 * still running (`429 AGENT_RUN_IN_PROGRESS` from `POST /v1/agent/chat`, as the
 * managed-http adapter serializes it). Unlike a rate limit it clears on its own
 * once that run finishes, so the chat retries it after a delay.
 */
export const isAgentRunInProgressError = (error?: Error | null): boolean =>
  getAgentErrorCode(error, 429) === 'AGENT_RUN_IN_PROGRESS'

/**
 * Whether the hosted agent refused the turn because the project and skill
 * instructions sent with it are over its cap (`400 AGENT_INSTRUCTIONS_TOO_LARGE`
 * from `POST /v1/agent/chat`). Skill instructions have no length cap of their
 * own, so one long skill is enough to trip it.
 */
export const isAgentInstructionsTooLargeError = (error?: Error | null): boolean =>
  getAgentErrorCode(error, 400) === 'AGENT_INSTRUCTIONS_TOO_LARGE'

/**
 * Whether the hosted agent refused the turn because the connection to its model
 * provider is off or has no key (`503 AGENT_PROVIDER_UNAVAILABLE` from
 * `POST /v1/agent/chat`). Only an administrator can fix it.
 */
export const isAgentProviderUnavailableError = (error?: Error | null): boolean =>
  getAgentErrorCode(error, 503) === 'AGENT_PROVIDER_UNAVAILABLE'

/** The `error.code` of a hosted agent refusal with the given status, as the managed-http adapter serializes it. */
const getAgentErrorCode = (error: Error | null | undefined, status: number): string | undefined => {
  if (!error?.message || getErrorStatusCode(error) !== status) {
    return undefined
  }
  const agentError = agentErrorBodySchema.safeParse(errorBodies(error).nested)
  return agentError.success ? agentError.data.error.code : undefined
}

/**
 * The provider/SDK's own retry verdict, if it survived serialization
 * (`serializeStreamError` includes `isRetryable` for `APICallError` and the
 * client-side `UnsupportedFunctionalityError`). `false` means identical input
 * will fail again (4xx, unsupported content); `true` / `undefined` means it may
 * be transient (408/409/5xx/network) and is worth the normal retry loop. This is
 * a more precise retry signal than "is it a 4xx", which wrongly buckets transient
 * 408s with deterministic 400s.
 */
export const getErrorRetryable = (error?: Error | null): boolean | undefined => {
  if (error && 'isRetryable' in error && typeof error.isRetryable === 'boolean') {
    return error.isRetryable
  }
  if (!error?.message) {
    return undefined
  }
  const parsed = parseJson(error.message)
  if (typeof parsed?.isRetryable === 'boolean') {
    return parsed.isRetryable
  }

  const status = getErrorStatusCode(error)
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429
    ? false
    : undefined
}

/**
 * Markers for "the request exceeds the model's context window" — emitted by every
 * provider, usually as a 400 that carries the token counts (e.g. Anthropic's
 * "prompt is too long: N tokens > M maximum", OpenAI's `context_length_exceeded`).
 * This is a distinct failure from a content rejection: the file *can* be read,
 * it's just too big — so it should NOT trigger attachment remediation (converting
 * native→text/images won't shrink it enough) and warrants its own guidance.
 */
const contextOverflowMarkers = [
  'context_length_exceeded',
  'context length',
  'maximum context',
  'prompt is too long',
  'exceeds the context window',
  'reduce the length of the messages',
  'too many tokens',
  'maximum number of tokens',
]

/** Check whether an error represents a context-window overflow (request too large). */
export const isContextOverflowError = (error?: Error | null): boolean => {
  if (!error?.message) {
    return false
  }
  // An org model's provider message never reaches the app; its code says so instead.
  if (getOrgModelErrorCode(error) === 'ORG_MODEL_CONTEXT_LENGTH') {
    return true
  }
  const parsed = parseJson(error.message)
  const message = (typeof parsed?.error === 'string' ? parsed.error : error.message).toLowerCase()
  return contextOverflowMarkers.some((marker) => message.includes(marker))
}

/** Read the rejected parameter from a structured provider body, including transport envelopes and Pi prefixes. */
const isToolParameterError = (message: string): boolean => {
  const parsed = parseJson(message)
  const serializedError = serializedErrorSchema.safeParse(parsed)
  const body = serializedError.success
    ? parseJson(serializedError.data.error)
    : (parsed ?? parseJson(message.replace(/^(?:\d{3}:?\s+|[^(]*\(\d{3}\):\s*)/, '')))
  return toolParameterResponseSchema.safeParse(body).success
}

/**
 * A content rejection: the endpoint rejected the *form* of the request body —
 * a file part it can't carry — surfaced as a 400 (e.g. the OpenAI-compat
 * `content.str` error) or the 422 `serializeStreamError` mints for a file-part
 * `UnsupportedFunctionalityError`. Deliberately narrow: it excludes auth
 * (401/403), not-found (404), timeouts (408), rate limits (429), context overflow,
 * structured tool-parameter errors, tool-support rejections, and the hosted
 * agent's oversized-instructions 400. Attachment remediation can fix none of
 * these by re-delivering as text/images. This is the ONLY signal that should
 * trigger remediation.
 */
export const isContentRejectionError = (error?: Error | null): boolean => {
  if (
    !error?.message ||
    isRateLimitError(error) ||
    isContextOverflowError(error) ||
    isAgentInstructionsTooLargeError(error) ||
    isToolSupportRejectionError(error)
  ) {
    return false
  }
  const status = getErrorStatusCode(error)
  return (status === 400 || status === 422) && !isToolParameterError(error.message)
}

/**
 * Creates a HandleError with optional stack trace if available
 */
export const createHandleError = (code: HandleErrorCode, message: string, originalError?: unknown): HandleError => {
  const error: HandleError = {
    code,
    message,
    originalError,
  }

  // Add stack trace if available
  if (originalError instanceof Error) {
    error.stackTrace = originalError.stack
  }

  return error
}
