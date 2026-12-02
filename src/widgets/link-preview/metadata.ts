/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isPublicWebUrl, publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { finalUrlHeader } from '@shared/proxy-protocol'
import { extractLinkPreviewMetadata, type LinkPreviewMetadata } from '@shared/link-preview-metadata'
import { previewDeadline } from './preview-deadline'
import { readBodyChunk } from './read-body'

const maxHtmlBytes = 2 * 1024 * 1024
const maxRedirects = 5

type PreviewFetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Read a page body, stopping once it passes the size limit.
 * A publisher that omits Content-Length cannot force the app to buffer the rest.
 */
const readPreviewHtml = async (body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> => {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await readBodyChunk(reader, signal)
      if (done) {
        break
      }
      size += value.byteLength
      if (size > maxHtmlBytes) {
        void reader.cancel().catch(() => {})
        throw new Error('Preview unavailable')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (size === 0) {
    throw new Error('Preview unavailable')
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

/**
 * The address a relative image resolves against.
 * The proxy reports the final page in `X-Proxy-Final-Url`. Native HTTP follows same-origin
 * redirects itself and leaves that address on `response.url`, which the header does not.
 */
const previewBaseUrl = (response: Response, requested: string): string => {
  const headerUrl = response.headers.get(finalUrlHeader)
  if (headerUrl && isPublicWebUrl(headerUrl)) {
    return headerUrl
  }
  if (response.url && isPublicWebUrl(response.url)) {
    return response.url
  }
  return requested
}

const redirectTarget = (current: string, location: string | null): string | null => {
  const next = location && URL.canParse(location, current) ? new URL(location, current).href : null
  return next && isPublicWebUrl(next) && next !== current ? next : null
}

/**
 * Fetch a page and read its preview metadata.
 * The caller chooses the hop. The universal proxy fetch uses the backend when this session proxies,
 * and native HTTP on desktop and mobile when Use Cloud Proxy is off. The choice does not depend on
 * which search provider found the link. A private or non-web URL is refused before any request.
 * One deadline covers every redirect and the body read, so a host that never answers cannot
 * leave the card on its skeleton.
 *
 * @param url - The page URL from the widget tag.
 * @param fetchImpl - Proxy or native fetch. Tests pass a stub.
 * @param acceptLanguage - The app language, presented to the page as `Accept-Language`.
 * @param timeoutMs - How long the whole load may take. Tests pass a short deadline.
 */
export const loadPreviewMetadata = async (
  url: string,
  fetchImpl: PreviewFetch,
  acceptLanguage: string,
  timeoutMs?: number,
): Promise<LinkPreviewMetadata> => {
  const headers = { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': acceptLanguage }
  const signal = previewDeadline(undefined, timeoutMs)
  const load = async (current: string, hopsLeft: number): Promise<LinkPreviewMetadata> => {
    if (!isPublicWebUrl(current)) {
      throw new Error('Preview unavailable')
    }
    const response = await fetchImpl(current, { headers, signal })
    if (response.status >= 300 && response.status < 400) {
      const next = redirectTarget(current, response.headers.get('location'))
      await response.body?.cancel()
      if (!next || hopsLeft === 0) {
        throw new Error('Preview unavailable')
      }
      return load(next, hopsLeft - 1)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Preview unavailable')
    }
    if (Number(response.headers.get('content-length')) > maxHtmlBytes) {
      await response.body?.cancel()
      throw new Error('Preview unavailable')
    }
    if (!response.body) {
      throw new Error('Preview unavailable')
    }
    const html = await readPreviewHtml(response.body, signal)
    const baseUrl = previewBaseUrl(response, current)
    const metadata = extractLinkPreviewMetadata(html, baseUrl)
    return { ...metadata, previewImageUrl: publicWebMediaUrl(metadata.previewImageUrl) }
  }
  return load(url, maxRedirects)
}
