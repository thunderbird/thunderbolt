/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { PreviewUnavailableError } from './preview-unavailable'

/** The card shows a 96px square; twice that keeps it sharp on high-density screens. */
const thumbnailEdge = 192

/**
 * Size that covers a `edge`×`edge` square while keeping the image's aspect ratio, as `object-cover` crops it.
 * Returns null when the image already fits, so it is kept as it is.
 */
export const coverSize = (
  width: number,
  height: number,
  edge = thumbnailEdge,
): { width: number; height: number } | null => {
  const scale = edge / Math.min(width, height)
  if (scale >= 1) {
    return null
  }
  return { width: Math.round(width * scale), height: Math.round(height * scale) }
}

/** Draw `bitmap` at `size` and encode it as WebP (PNG where the webview cannot encode WebP). */
const encodeThumbnail = async (bitmap: ImageBitmap, size: { width: number; height: number }): Promise<Blob> => {
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('Canvas 2D context unavailable')
  }
  context.drawImage(bitmap, 0, 0, size.width, size.height)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('Could not encode preview thumbnail'))),
      'image/webp',
      0.85,
    ),
  )
}

/**
 * Shrink a preview image to thumbnail size before it is cached.
 * An image that already fits is returned unchanged, so a small GIF keeps its animation.
 * The smaller copy is WebP, or PNG where the webview cannot encode WebP (WebKit); both keep transparency.
 *
 * Bytes that carry an image signature but do not decode are the publisher's, so they are reported as
 * unavailable and remembered like any other bad image. A failure on the device's side (no
 * `createImageBitmap` in an older webview, no canvas context, an encoder that returns nothing) keeps the
 * original, so an image that downloaded fine is still shown and cached instead of fetched again on every view.
 *
 * @param blob - A PNG, JPEG, GIF, or WebP the preview loader has already checked.
 */
export const previewThumbnail = async (blob: Blob): Promise<Blob> => {
  if (typeof createImageBitmap === 'undefined') {
    return blob
  }
  const bitmap = await createImageBitmap(blob).catch(() => {
    throw new PreviewUnavailableError('Preview image unavailable')
  })
  try {
    const size = coverSize(bitmap.width, bitmap.height)
    if (!size) {
      return blob
    }
    return await encodeThumbnail(bitmap, size).catch((error: unknown) => {
      console.warn('Preview thumbnail resize failed; keeping the original', error)
      return blob
    })
  } finally {
    bitmap.close()
  }
}
