/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { loadDevicePreviewImage } from './device-image'
import { getCachedPreviewImage, putCachedPreviewImage } from './image-cache'
import { previewThumbnail } from './thumbnail'

type PreviewFetch = (url: string, init?: RequestInit) => Promise<Response>

type CachedPreviewImageDeps = {
  readCache: (url: string) => Promise<Blob | null>
  writeCache: (url: string, blob: Blob) => Promise<void>
  download: (url: string, fetchImpl: PreviewFetch, signal?: AbortSignal) => Promise<Blob>
  shrink: (blob: Blob) => Promise<Blob>
}

const defaultDeps: CachedPreviewImageDeps = {
  readCache: getCachedPreviewImage,
  writeCache: putCachedPreviewImage,
  download: loadDevicePreviewImage,
  shrink: previewThumbnail,
}

/**
 * Load a preview thumbnail, from this device's cache when it has one.
 * Otherwise the image is downloaded on the session's hop, shrunk to thumbnail size, and cached,
 * so a reload or a reopened chat costs no request.
 *
 * The cache only saves requests. When IndexedDB is unavailable (some private modes) or a write
 * fails, the card still shows the downloaded image.
 *
 * @param url - A public image URL already chosen for the card.
 * @param fetchImpl - Proxy or native fetch.
 * @param signal - Cancellation from the image query.
 * @param deps - Storage, download, and resize steps. Tests pass stubs.
 */
export const loadCachedPreviewImage = async (
  url: string,
  fetchImpl: PreviewFetch,
  signal?: AbortSignal,
  deps: CachedPreviewImageDeps = defaultDeps,
): Promise<Blob> => {
  const cached = await deps.readCache(url).catch((error: unknown) => {
    console.warn('Preview image cache read failed', error)
    return null
  })
  if (cached) {
    return cached
  }
  // The card may have unmounted while the cache was read; a cancelled load costs no request.
  signal?.throwIfAborted()
  const thumbnail = await deps.shrink(await deps.download(url, fetchImpl, signal))
  await deps.writeCache(url, thumbnail).catch((error: unknown) => {
    console.warn('Preview image cache write failed', error)
  })
  return thumbnail
}
