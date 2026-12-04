/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { nativeFetch } from '@/lib/native-fetch'
import { rasterType } from '@/office/raster-type'
import { previewDeadline } from './preview-deadline'
import { PreviewUnavailableError } from './preview-unavailable'
import { readBodyChunk } from './read-body'

const maxImageBytes = 2 * 1024 * 1024
const maxRedirects = 5
const previewImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

type PreviewFetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * The preview type the file signature names, or null when it isn't PNG, JPEG, GIF, or WebP.
 * The signature wins over Content-Type: many servers derive the header from the file extension,
 * so a JPEG served as `image/png` is still a JPEG, and the blob is labelled with what the bytes are.
 */
const imageType = (bytes: Uint8Array): string | null => {
  const sniffed = rasterType(bytes)
  return sniffed !== undefined && previewImageTypes.has(sniffed) ? sniffed : null
}

/**
 * Read a preview body, stopping once it passes the size limit.
 * A publisher that omits Content-Length cannot force the app to buffer the rest.
 */
const readPreviewBytes = async (
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => {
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
      if (size > maxImageBytes) {
        void reader.cancel().catch(() => {})
        throw new PreviewUnavailableError('Preview image unavailable')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (size === 0) {
    throw new PreviewUnavailableError('Preview image unavailable')
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * Load preview-image bytes and keep only a small raster image.
 * The caller chooses the hop. The universal proxy fetch uses the backend when this session proxies,
 * and native HTTP on desktop and mobile when Use Cloud Proxy is off. Either way the card shows a blob.
 *
 * One deadline covers every redirect and the body read. `signal` cancels the load when the card unmounts.
 *
 * @param url - A public image URL already chosen for the card.
 * @param fetchImpl - Proxy or native fetch. Tests pass a stub.
 * @param signal - Cancellation from the image query. Optional.
 */
export const loadDevicePreviewImage = async (
  url: string,
  fetchImpl: PreviewFetch = nativeFetch,
  signal?: AbortSignal,
): Promise<Blob> => {
  const deadline = previewDeadline(signal)
  let current = url
  for (let hop = 0; hop < maxRedirects; hop++) {
    const response = await fetchImpl(current, {
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif' },
      signal: deadline,
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      const next = location && URL.canParse(location, current) ? new URL(location, current).href : null
      const safe = publicWebMediaUrl(next)
      if (!safe || safe === current) {
        throw new PreviewUnavailableError('Preview image unavailable')
      }
      current = safe
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new PreviewUnavailableError('Preview image unavailable')
    }
    if (Number(response.headers.get('content-length')) > maxImageBytes) {
      await response.body?.cancel()
      throw new PreviewUnavailableError('Preview image unavailable')
    }
    if (!response.body) {
      throw new PreviewUnavailableError('Preview image unavailable')
    }
    const bytes = await readPreviewBytes(response.body, deadline)
    const type = imageType(bytes)
    if (!type) {
      throw new PreviewUnavailableError('Preview image unavailable')
    }
    return new Blob([bytes], { type })
  }
  throw new PreviewUnavailableError('Preview image unavailable')
}
