/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { HttpError } from '@/lib/http'
import { finalUrlHeader, targetErrorHeader } from '@shared/proxy-protocol'
import { isBriefUpstreamStatus, previewUnavailableCode } from '@shared/link-preview-metadata'

/**
 * The publisher's page or image could not be used: its domain does not exist, it answered with an
 * error, refused a redirect, or sent something too large or not an image. The preview cache remembers this for a while, so the
 * card does not ask again on every reload.
 *
 * Anything else that fails (our backend's own errors such as a 429, a network error, a timeout) is a
 * plain `Error` and is not remembered.
 */
export class PreviewUnavailableError extends Error {
  constructor(message = 'Preview unavailable') {
    super(message)
    this.name = 'PreviewUnavailableError'
  }
}

/** The fetch a preview loader runs on: the universal proxy fetch, native HTTP, or a test stub. */
export type PreviewFetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Keep the preview loaders from blaming the publisher for our backend's own errors.
 * The universal proxy stamps `X-Proxy-Final-Url` on every response it relays, and `X-Proxy-Target-Error`
 * on a failure the target caused (a domain that does not exist, a blocked address, a redirect loop). A
 * failed response with neither came from our backend (a rate limit, an expired session, an outage) and is
 * thrown as a plain error. Native HTTP talks to the publisher directly, so every response is the publisher's.
 * A publisher's brief failure (a 5xx or a 429, `isBriefUpstreamStatus`) is a plain error on either path, so
 * it is retried on the next view; a failure the proxy marks as the target's stays the publisher's.
 *
 * @param fetchImpl - The session's universal fetch.
 * @param viaProxy - Whether this session sends public URLs through the universal proxy.
 */
export const publisherFetch =
  (fetchImpl: PreviewFetch, viaProxy: boolean): PreviewFetch =>
  async (url, init) => {
    const response = await fetchImpl(url, init)
    if (response.ok || (viaProxy && response.headers.has(targetErrorHeader))) {
      return response
    }
    const fromProxy = viaProxy && !response.headers.has(finalUrlHeader)
    if (fromProxy || isBriefUpstreamStatus(response.status)) {
      await response.body?.cancel()
      throw new Error(`Preview request failed with status ${response.status}`)
    }
    return response
  }

/** Whether `error` is `POST /v1/preview` reporting that the page itself could not be read. */
const isPreviewEndpointUnavailable = async (error: unknown): Promise<boolean> => {
  const httpError = error instanceof Error && error.cause instanceof HttpError ? error.cause : error
  if (!(httpError instanceof HttpError) || httpError.response.status !== 422) {
    return false
  }
  const body = (await httpError.response.json().catch(() => ({}))) as { code?: string }
  return body.code === previewUnavailableCode
}

/**
 * Wrap a `POST /v1/preview` call so its "page unavailable" answer becomes a `PreviewUnavailableError`.
 * Anything else, such as a 502 or 504 from a gateway or a publisher's brief failure, stays a plain error.
 */
export const withPreviewEndpointErrors =
  <T>(load: (params: { url: string }) => Promise<T>) =>
  async (params: { url: string }): Promise<T> => {
    try {
      return await load(params)
    } catch (error) {
      if (await isPreviewEndpointUnavailable(error)) {
        throw new PreviewUnavailableError()
      }
      throw error
    }
  }
