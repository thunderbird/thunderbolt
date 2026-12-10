/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type { InferenceLogger } from '@/inference/client'
import type { OrgModelErrorCode } from '@shared/org-model-errors'
import { classifyOrgModelFailure, type OrgModelUpstream, type OrgModelUpstreamFailure } from './model-upstream'
import { OrgSecretNotFoundError, OrgSecretUrlMismatchError, readOrgSecretForUrl } from './secrets'

/*
 * What the chat routes keep from the org model path for calls on an admin's connection: reading its key,
 * the fixed refusals and the stream wrappers. The call itself is metered by the managed path, like every
 * other model's.
 */

const errorResponse = (status: number, code: OrgModelErrorCode) => Response.json({ error: { code } }, { status })

/** A 404 `ORG_MODEL_UNAVAILABLE`, which the app reads as a model it can no longer use. */
export const modelUnavailableResponse = () => errorResponse(404, 'ORG_MODEL_UNAVAILABLE')

/** A 502 `ORG_MODEL_WRONG_API`: the model's connection speaks the other wire than the route called. */
export const wrongApiResponse = () => errorResponse(502, 'ORG_MODEL_WRONG_API')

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

/** The fixed response for an SDK error from an admin connection's provider. */
export const orgUpstreamFailureResponse = (error: unknown): Response =>
  upstreamErrorResponse(classifyOrgModelFailure(error))

/**
 * Where a call on an admin connection goes, with its key read for this one call. A key that is gone or
 * bound to another URL is the refusal to send instead.
 */
export const readOrgUpstream = async (
  database: QueryableDatabase,
  connection: { url: string; secretId: string | null },
  wire: OrgModelUpstream['wire'],
  logger?: InferenceLogger,
): Promise<OrgModelUpstream | Response> => {
  if (!connection.secretId) {
    return { wire, url: connection.url, key: null }
  }
  try {
    const key = await readOrgSecretForUrl(database, connection.secretId, connection.url)
    return { wire, url: connection.url, key }
  } catch (error) {
    if (error instanceof OrgSecretNotFoundError || error instanceof OrgSecretUrlMismatchError) {
      logger?.error?.(
        { event: 'org_model_key_unusable', provider: 'org' },
        'An org model key is gone or bound to another URL',
      )
      return errorResponse(502, 'ORG_MODEL_UPSTREAM_AUTH')
    }
    throw error
  }
}

/** What ends a reply's stream when its provider failed mid-way: the SDK's error can quote the provider's body. */
class OrgModelStreamError extends Error {
  constructor() {
    super('The org model stream failed')
    this.name = 'OrgModelStreamError'
  }
}

/** `stream`, ending with `OrgModelStreamError` in place of whatever error ended it. */
export const withBodyFreeError = (stream: ReadableStream<Uint8Array>) => {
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
export const withPickId = <Event>(
  stream: AsyncIterable<Event> & { controller: AbortController },
  pickId: string,
  rename: (event: Event, pickId: string) => Event,
): AsyncIterable<Event> & { controller: AbortController } => mapEvents(stream, (event) => rename(event, pickId))

/** `stream` with each event passed through `map` on its way out, and the same upstream controller. */
export const mapEvents = <Event>(
  stream: AsyncIterable<Event> & { controller: AbortController },
  map: (event: Event) => Event,
): AsyncIterable<Event> & { controller: AbortController } => ({
  controller: stream.controller,
  [Symbol.asyncIterator]: () => {
    const events = stream[Symbol.asyncIterator]()
    return {
      next: async () => {
        const next = await events.next()
        return next.done ? next : { done: false, value: map(next.value) }
      },
      return: async (value?: unknown) => (await events.return?.(value)) ?? { done: true, value: undefined },
    }
  },
})
