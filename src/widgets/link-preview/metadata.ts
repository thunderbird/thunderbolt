/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isPublicWebUrl, publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { finalUrlHeader } from '@shared/proxy-protocol'
import { extractLinkPreviewMetadata, type LinkPreviewMetadata } from '@shared/link-preview-metadata'

const maxHtmlBytes = 2 * 1024 * 1024
const maxRedirects = 5

type PreviewFetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Read a page body, stopping once it passes the size limit.
 * A publisher that omits Content-Length cannot force the app to buffer the rest.
 */
const readPreviewHtml = async (body: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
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

const redirectTarget = (current: string, location: string | null): string | null => {
  const next = location && URL.canParse(location, current) ? new URL(location, current).href : null
  return next && isPublicWebUrl(next) && next !== current ? next : null
}

/**
 * Fetch a page and read its preview metadata.
 * The caller chooses the hop. The universal proxy fetch uses the backend when this session proxies,
 * and native HTTP on desktop and mobile when Use Cloud Proxy is off. The choice does not depend on
 * which search provider found the link. A private or non-web URL is refused before any request.
 *
 * @param url - The page URL from the widget tag.
 * @param fetchImpl - Proxy or native fetch. Tests pass a stub.
 * @param acceptLanguage - The app language, presented to the page as `Accept-Language`.
 */
export const loadPreviewMetadata = async (
  url: string,
  fetchImpl: PreviewFetch,
  acceptLanguage: string,
): Promise<LinkPreviewMetadata> => {
  const headers = { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': acceptLanguage }
  const load = async (current: string, hopsLeft: number): Promise<LinkPreviewMetadata> => {
    if (!isPublicWebUrl(current)) {
      throw new Error('Preview unavailable')
    }
    const response = await fetchImpl(current, { headers })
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
    const html = await readPreviewHtml(response.body)
    const finalUrl = response.headers.get(finalUrlHeader)
    const baseUrl = finalUrl && isPublicWebUrl(finalUrl) ? finalUrl : current
    const metadata = extractLinkPreviewMetadata(html, baseUrl)
    return { ...metadata, previewImageUrl: publicWebMediaUrl(metadata.previewImageUrl) }
  }
  return load(url, maxRedirects)
}
