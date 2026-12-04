/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { encodeImage } from '@/lib/encode-webp'
import { PreviewUnavailableError } from './preview-unavailable'

/** The card shows a 96px square; twice that keeps it sharp on high-density screens. */
const thumbnailEdge = 192

/** A little above the attachment compressor's 0.82: at thumbnail size the extra quality costs few bytes. */
const thumbnailQuality = 0.85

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

/**
 * Encode the thumbnail as WebP where the webview can. WebKit cannot and hands back PNG, which for a photo
 * outweighs the JPEG it came from, so a JPEG source is encoded as JPEG there instead: it has no transparency
 * to lose. Any other source keeps the PNG, which preserves its transparency.
 */
const encodeThumbnail = async (bitmap: ImageBitmap, width: number, height: number, source: Blob): Promise<Blob> => {
  const webp = await encodeImage(bitmap, width, height, 'image/webp', thumbnailQuality)
  if (webp.type === 'image/webp' || source.type !== 'image/jpeg') {
    return webp
  }
  return encodeImage(bitmap, width, height, 'image/jpeg', thumbnailQuality)
}

/**
 * Shrink a preview image to thumbnail size before it is cached.
 * An image that already fits is returned unchanged, so a small GIF keeps its animation.
 * The smaller copy is WebP; where the webview cannot encode WebP (WebKit) it is JPEG for a JPEG source and
 * PNG otherwise (`encodeThumbnail`). A copy that is not smaller in bytes is dropped for the original.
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
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' }).catch(() => {
    throw new PreviewUnavailableError('Preview image unavailable')
  })
  try {
    const size = coverSize(bitmap.width, bitmap.height)
    if (!size) {
      return blob
    }
    const encoded = await encodeThumbnail(bitmap, size.width, size.height, blob).catch((error: unknown) => {
      console.warn('Preview thumbnail resize failed; keeping the original', error)
      return blob
    })
    return encoded.size < blob.size ? encoded : blob
  } finally {
    bitmap.close()
  }
}
