/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/elysia-plugin'
import { createAuthMacro } from '@/auth/elysia-plugin'
import { safeErrorHandler } from '@/middleware/error-handling'
import { acceptLanguageFor } from '@shared/i18n/accept-language'
import {
  BlockedUrlError,
  createSafeFetch,
  TooManyRedirectsError,
  UnresolvableHostError,
  validateSafeUrl,
  type DnsLookup,
} from '@/utils/url-validation'
import {
  extractLinkPreviewMetadata,
  isBriefUpstreamStatus,
  previewUnavailableCode,
} from '@shared/link-preview-metadata'
import { Elysia, t, type AnyElysia } from 'elysia'

export type PreviewDto = {
  previewImageUrl: string | null
  summary: string | null
  title: string | null
  siteName: string | null
}

const maxHtmlBytes = 2 * 1024 * 1024
const defaultFetchTimeoutMs = 10_000
const userAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

type PreviewUnavailable = { error: string; code: typeof previewUnavailableCode }

/**
 * The publisher's page cannot be previewed (a lasting error status, a blocked address, a domain that does not
 * exist, a redirect loop, an empty or oversized body). An error status rather than an empty preview, so the app
 * never saves it as the page's preview for good; never cached here. A 422 rather than a 5xx: the failure is the
 * publisher's, so it stays out of our error rate. The code tells the app it may remember the failure for a
 * while, so only failures that say something about the URL itself answer with it.
 */
const previewUnavailable = (set: { status?: number | string }): PreviewUnavailable => {
  set.status = 422
  return { error: 'Preview unavailable', code: previewUnavailableCode }
}

/**
 * Whether a thrown fetch error says something lasting about the URL: a blocked address, a domain that does
 * not exist or a redirect loop answers the same way on the next try. Anything else (our own timeout, a DNS
 * timeout, a reset connection) may be ours or brief, so the app retries it on the next view.
 */
const isPublisherFailure = (error: unknown): boolean =>
  error instanceof BlockedUrlError || error instanceof TooManyRedirectsError || error instanceof UnresolvableHostError

/** Read up to `maxBytes` from a body stream, returning null if the cap is exceeded.
 *  Avoids buffering an entire response when Content-Length is missing or lying. */
const readCappedBody = async (body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> => {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export type CreatePreviewRoutesOptions = {
  auth: Auth
  fetchFn?: typeof fetch
  rateLimit?: AnyElysia
  dnsLookup?: DnsLookup
  /** How long the page fetch and body read may take. Tests pass a short one. Default 10s. */
  fetchTimeoutMs?: number
}

export const createPreviewRoutes = (options: CreatePreviewRoutesOptions) => {
  const { auth, rateLimit, dnsLookup, fetchTimeoutMs = defaultFetchTimeoutMs } = options
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const safeFetch = createSafeFetch(fetchFn, dnsLookup)

  return new Elysia({ name: 'preview-routes' })
    .onError(safeErrorHandler)
    .use(createAuthMacro(auth))
    .guard({ auth: true }, (g) => {
      if (rateLimit) {
        g.use(rateLimit)
      }
      // POST so target URLs do not appear in access logs.
      return g.post(
        '/preview',
        async ({ body, request, set }): Promise<PreviewDto | PreviewUnavailable | { error: string }> => {
          const targetUrl = body.url
          const validation = validateSafeUrl(targetUrl)
          if (!validation.valid) {
            set.status = 400
            return { error: validation.error ?? 'Invalid URL' }
          }

          const controller = new AbortController()
          const timeoutId = setTimeout(() => controller.abort(), fetchTimeoutMs)
          try {
            const response = await safeFetch(targetUrl, {
              method: 'GET',
              headers: {
                'User-Agent': userAgent,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                'Accept-Language': acceptLanguageFor(request.headers.get('x-app-language')),
              },
              signal: controller.signal,
            })

            if (!response.ok) {
              await response.body?.cancel()
              if (isBriefUpstreamStatus(response.status)) {
                set.status = 502
                return { error: 'Preview fetch failed' }
              }
              return previewUnavailable(set)
            }
            const contentLength = response.headers.get('content-length')
            const parsed = contentLength ? parseInt(contentLength, 10) : null
            if (parsed !== null && Number.isFinite(parsed) && parsed > maxHtmlBytes) {
              return previewUnavailable(set)
            }
            if (!response.body) {
              return previewUnavailable(set)
            }
            const buffer = await readCappedBody(response.body, maxHtmlBytes)
            // An empty page would become an all-null preview that the app caches for good, so it is remembered
            // as unavailable instead and tried again after the app's 12 hours.
            if (!buffer || buffer.byteLength === 0) {
              return previewUnavailable(set)
            }
            const html = new TextDecoder().decode(buffer)
            // Cache successful OG metadata per-user for 10 minutes. Safe here (unlike
            // /v1/proxy) because the response is a small, derived JSON DTO — not the
            // raw upstream body — and the key space is bounded by the request body
            // plus the caller's app language (no `?token=` style explosion).
            // `private` keeps shared/CDN caches out.
            // Only set on the success path so transient upstream failures (502)
            // aren't sticky for 10 minutes.
            set.headers['Cache-Control'] = 'private, max-age=600'
            return extractLinkPreviewMetadata(html, targetUrl)
          } catch (error) {
            if (isPublisherFailure(error)) {
              return previewUnavailable(set)
            }
            if (controller.signal.aborted) {
              set.status = 504
              return { error: 'Preview timed out' }
            }
            set.status = 502
            return { error: 'Preview fetch failed' }
          } finally {
            clearTimeout(timeoutId)
          }
        },
        { body: t.Object({ url: t.String() }) },
      )
    })
}
