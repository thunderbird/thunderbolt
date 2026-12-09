/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Draw `bitmap` at `width`×`height` and encode it as `type`, preferring OffscreenCanvas and falling back to a
 * detached `<canvas>` element where it is missing. A webview that cannot encode `type` returns PNG, as the
 * canvas spec requires, so check the result's `type`: WebKit encodes JPEG and PNG but not WebP.
 *
 * @param bitmap - The decoded image.
 * @param width - Output width in pixels.
 * @param height - Output height in pixels.
 * @param type - The MIME type to ask for, such as `image/webp` or `image/jpeg`.
 * @param quality - Lossy quality, 0 to 1. PNG ignores it.
 * @throws When the webview has no 2D context or the encoder returns nothing.
 */
export const encodeImage = async (
  bitmap: ImageBitmap,
  width: number,
  height: number,
  type: string,
  quality: number,
): Promise<Blob> => {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      throw new Error('2D context unavailable')
    }
    ctx.drawImage(bitmap, 0, 0, width, height)
    return canvas.convertToBlob({ type, quality })
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('2D context unavailable')
  }
  ctx.drawImage(bitmap, 0, 0, width, height)
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob returned null'))), type, quality)
  })
}

/**
 * Encode `bitmap` as WebP at `width`×`height` (see `encodeImage`). A webview that cannot encode WebP (WebKit)
 * returns PNG; both keep transparency.
 *
 * @param bitmap - The decoded image.
 * @param width - Output width in pixels.
 * @param height - Output height in pixels.
 * @param quality - WebP quality, 0 to 1. PNG ignores it.
 * @throws When the webview has no 2D context or the encoder returns nothing.
 */
export const encodeWebp = (bitmap: ImageBitmap, width: number, height: number, quality: number): Promise<Blob> =>
  encodeImage(bitmap, width, height, 'image/webp', quality)
