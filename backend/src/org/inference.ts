/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import type { InferenceLogger } from '@/inference/client'
import { errorKindFromStatus, type InferenceErrorKind } from '@/inference/error-kind'
import type { captureInferenceError } from '@/posthog/client'
import { createAnthropicSSEStream } from '@/utils/anthropic-streaming'
import { createSSEStreamFromCompletion } from '@/utils/streaming'
import type { MessageCreateParamsStreaming } from '@anthropic-ai/sdk/resources/messages'
import type { OrgModelErrorCode } from '@shared/org-model-errors'
import { toOrgModelId } from '@shared/org-model-id'
import type { MemberOrgModel } from '@shared/org-models'
import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions'
import { loadMemberGroups } from './access'
import { createOrgResourceDenialRecorder, type OrgResourceDenialReason } from './audit'
import { findOrgModelForCall } from './models'
import {
  classifyOrgModelFailure,
  failureName,
  createOrgAnthropicClient,
  createOrgOpenAIClient,
  isOrgModelUpstreamError,
  type OrgModelUpstream,
  type OrgModelUpstreamFailure,
} from './model-upstream'
import { OrgSecretNotFoundError, OrgSecretUrlMismatchError, readOrgSecretForUrl } from './secrets'
import type { OrgUpstreamDeps } from './upstream'

/** The provider and model every log and telemetry event of this path names. Never the URL, the key or an id. */
const telemetryName = 'org' as const

const maxModelIdLength = 255

const errorResponse = (status: number, code: OrgModelErrorCode) => Response.json({ error: { code } }, { status })

/** A 404 `ORG_MODEL_UNAVAILABLE`, which the app reads as a model it can no longer use. */
export const modelUnavailableResponse = () => errorResponse(404, 'ORG_MODEL_UNAVAILABLE')

/**
 * The response for a failed upstream call. The provider's status never passes through: a 401 would
 * read as the member's own session ending, and a 426 as this app needing an update. A request the
 * provider rejects is a 422, the status the app treats as one it can change; a 429 stays a 429. The
 * provider's body is never passed on.
 */
const upstreamErrorResponse = (failure: OrgModelUpstreamFailure): Response => {
  switch (failure) {
    case 'auth':
      return errorResponse(502, 'ORG_MODEL_UPSTREAM_AUTH')
    case 'not_found':
      return errorResponse(502, 'ORG_MODEL_UPSTREAM_NOT_FOUND')
    case 'blocked':
      return errorResponse(502, 'ORG_MODEL_UPSTREAM_BLOCKED')
    case 'rate_limit':
      return errorResponse(429, 'ORG_MODEL_RATE_LIMITED')
    case 'context_length':
      return errorResponse(422, 'ORG_MODEL_CONTEXT_LENGTH')
    case 'rejected':
      return errorResponse(422, 'ORG_MODEL_UPSTREAM_REJECTED')
    case 'connection':
      return errorResponse(502, 'ORG_MODEL_UPSTREAM_UNREACHABLE')
    case 'upstream_error':
      return errorResponse(502, 'ORG_MODEL_UPSTREAM_ERROR')
  }
}

/** The telemetry category of a failed call, from its body-free failure. */
const telemetryKind = (failure: OrgModelUpstreamFailure, status: number): InferenceErrorKind => {
  if (failure === 'auth' || failure === 'rate_limit' || failure === 'connection' || failure === 'context_length') {
    return failure
  }
  return failure === 'upstream_error' ? 'upstream_error' : errorKindFromStatus(status)
}

type OrgInferenceOptions = OrgUpstreamDeps & {
  auth: Auth
  database: typeof DbType
  captureInferenceErrorFn: typeof captureInferenceError
  logger?: InferenceLogger
}

/** Who calls: the session's user. `isAnonymous` is required so no caller forgets it. */
type OrgInferenceUser = { id: string; isAnonymous: boolean | null | undefined }

/** What a call carries from its route: the member's cancel signal and the stream's response headers. */
type OrgCallContext = { signal: AbortSignal; headers: Record<string, string> }

/** What ends a reply's stream when its provider failed mid-way: the SDK's error can quote the provider's body. */
class OrgModelStreamError extends Error {
  constructor() {
    super('The org model stream failed')
    this.name = 'OrgModelStreamError'
  }
}

/** `stream`, ending with `OrgModelStreamError` in place of whatever error ended it. */
const withBodyFreeError = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader()
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch {
        controller.error(new OrgModelStreamError())
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

/**
 * `stream` with the upstream model id replaced by the member's pick id in every event that names
 * one, so the upstream id never reaches the device (Pi keeps a chunk's `model`, and compaction saves
 * it into synced message metadata).
 */
const withPickId = <Event>(
  stream: AsyncIterable<Event> & { controller: AbortController },
  pickId: string,
  rename: (event: Event, pickId: string) => Event,
): AsyncIterable<Event> & { controller: AbortController } => ({
  controller: stream.controller,
  [Symbol.asyncIterator]: () => {
    const events = stream[Symbol.asyncIterator]()
    return {
      next: async () => {
        const next = await events.next()
        return next.done ? next : { done: false, value: rename(next.value, pickId) }
      },
      return: async (value?: unknown) => (await events.return?.(value)) ?? { done: true, value: undefined },
    }
  },
})

type Resolution = { upstream: OrgModelUpstream; model: string } | { refusal: Response }

/**
 * Org model inference for the chat routes. On every request: the caller is a member with access,
 * the model and its connection are enabled and not removed, the model's wire matches the route,
 * then its key is read for this one call. A member's refusal is recorded within the denial budget.
 * There is no usage ledger here; the per-user rate limit applies. Every call answers a `Response`:
 * the reply's stream, or a refusal with a fixed status and code.
 */
export const createOrgInference = ({
  auth,
  database,
  captureInferenceErrorFn,
  logger,
  ...deps
}: OrgInferenceOptions) => {
  const recordDenial = createOrgResourceDenialRecorder(database)
  const unavailable = () => ({ refusal: modelUnavailableResponse() })

  const deny = async (user: OrgInferenceUser, modelId: string, reason: OrgResourceDenialReason) => {
    await recordDenial({ actor: user, target: { type: 'org_model', id: modelId }, reason })
    return unavailable()
  }

  const resolve = async (
    user: OrgInferenceUser,
    modelId: string,
    wire: MemberOrgModel['wire'],
  ): Promise<Resolution> => {
    // An id is a UUID; anything far longer is refused before it reaches the audit log.
    if (user.isAnonymous || modelId.length > maxModelIdLength) {
      return unavailable()
    }
    const { adapter } = await auth.$context
    if (!(await loadMemberGroups({ adapter, database }, user.id))) {
      return deny(user, modelId, 'NO_ACCESS')
    }
    const found = await findOrgModelForCall(database, modelId)
    if (found.state === 'deleted') {
      return deny(user, modelId, 'DELETED')
    }
    if (found.state === 'disabled') {
      return deny(user, modelId, 'DISABLED')
    }
    if (found.wire !== wire) {
      return { refusal: errorResponse(502, 'ORG_MODEL_WRONG_API') }
    }
    if (!found.secretId) {
      return { upstream: { wire, url: found.url, key: null }, model: found.model }
    }
    try {
      const key = await readOrgSecretForUrl(database, found.secretId, found.url)
      return { upstream: { wire, url: found.url, key }, model: found.model }
    } catch (error) {
      if (error instanceof OrgSecretNotFoundError || error instanceof OrgSecretUrlMismatchError) {
        logger?.error?.(
          { event: 'org_model_key_unusable', provider: telemetryName },
          'An org model key is gone or bound to another URL',
        )
        return { refusal: errorResponse(502, 'ORG_MODEL_UPSTREAM_AUTH') }
      }
      throw error
    }
  }

  const report = (status: number, errorKind: InferenceErrorKind, phase?: 'stream') =>
    captureInferenceErrorFn({ provider: telemetryName, status, errorKind, model: telemetryName, phase })

  /** A stream the provider broke mid-way: one body-free log line, since the member's stream ends with no reason. */
  const onStreamError = (error: unknown) => {
    const failure = isOrgModelUpstreamError(error) ? classifyOrgModelFailure(error) : 'upstream_error'
    logger?.error?.(
      { event: 'org_model_stream_failed', provider: telemetryName, reason: failure, errorClass: failureName(error) },
      'An org model stream failed',
    )
    report(502, telemetryKind(failure, 502), 'stream')
  }

  /**
   * Resolve the model on `wire`, then stream what `call` starts. A provider's failure becomes a
   * fixed refusal; anything else is a bug, thrown so the error handler logs it.
   */
  const run = async (
    user: OrgInferenceUser,
    modelId: string,
    wire: MemberOrgModel['wire'],
    { signal, headers }: OrgCallContext,
    call: (upstream: OrgModelUpstream, model: string) => Promise<ReadableStream<Uint8Array>>,
  ): Promise<Response> => {
    const resolution = await resolve(user, modelId, wire)
    if ('refusal' in resolution) {
      return resolution.refusal
    }
    try {
      return new Response(withBodyFreeError(await call(resolution.upstream, resolution.model)), { headers })
    } catch (error) {
      if (!isOrgModelUpstreamError(error)) {
        throw error
      }
      const failure = classifyOrgModelFailure(error)
      const response = upstreamErrorResponse(failure)
      // A member who stopped or left caused nothing worth reporting; nor, by the same check, the two-hour deadline.
      if (!signal.aborted) {
        report(response.status, telemetryKind(failure, response.status))
      }
      return response
    }
  }

  /** Stream an OpenAI-compatible completion, or the response that refuses it. */
  const completions = (
    user: OrgInferenceUser,
    modelId: string,
    request: Omit<ChatCompletionCreateParamsStreaming, 'model' | 'stream'>,
    context: OrgCallContext,
  ) =>
    run(user, modelId, 'openai', context, async (upstream, model) => {
      const completion = await createOrgOpenAIClient(upstream, deps).chat.completions.create(
        { ...request, model, stream: true },
        { signal: context.signal },
      )
      return createSSEStreamFromCompletion(
        withPickId(completion, toOrgModelId(modelId), (chunk, id) => ({ ...chunk, model: id })),
        {
          onError: onStreamError,
        },
      )
    })

  /** Stream an Anthropic Messages reply, or the response that refuses it. */
  const messages = (
    user: OrgInferenceUser,
    modelId: string,
    request: Omit<MessageCreateParamsStreaming, 'model'>,
    context: OrgCallContext,
  ) =>
    run(user, modelId, 'anthropic', context, async (upstream, model) => {
      const stream = await createOrgAnthropicClient(upstream, deps).messages.create(
        { ...request, model },
        { signal: context.signal },
      )
      return createAnthropicSSEStream(
        withPickId(stream, toOrgModelId(modelId), (event, id) =>
          event.type === 'message_start' ? { ...event, message: { ...event.message, model: id } } : event,
        ),
        { onError: onStreamError },
      )
    })

  return { completions, messages }
}
