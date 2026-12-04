/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { PreviewUnavailableError } from './preview-unavailable'
import { coverSize, previewThumbnail } from './thumbnail'

describe('coverSize', () => {
  it('keeps an image that already fits the thumbnail', () => {
    expect(coverSize(192, 400)).toBeNull()
    expect(coverSize(50, 50)).toBeNull()
  })

  it('scales the short side to the thumbnail edge and keeps the aspect ratio', () => {
    expect(coverSize(1200, 630)).toEqual({ width: 366, height: 192 })
    expect(coverSize(400, 800)).toEqual({ width: 192, height: 384 })
  })
})

describe('previewThumbnail', () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap
  const originalCreateElement = document.createElement
  const originalOffscreenCanvas = globalThis.OffscreenCanvas
  beforeEach(() => {
    // Exercise the `<canvas>` path, which `stubCanvas` replaces; `encode-webp.test.ts` covers OffscreenCanvas.
    // @ts-expect-error -- simulating a webview without OffscreenCanvas
    globalThis.OffscreenCanvas = undefined
  })
  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap
    globalThis.OffscreenCanvas = originalOffscreenCanvas
    document.createElement = originalCreateElement
  })

  const photo = new Blob(['a full-size jpeg'], { type: 'image/jpeg' })

  /** A decoder that reports a `width`×`height` bitmap and records whether it was closed. */
  const stubBitmap = (width: number, height: number) => {
    const close = mock(() => {})
    globalThis.createImageBitmap = (async () => ({ width, height, close })) as unknown as typeof createImageBitmap
    return close
  }

  /** A canvas whose 2D context is `context` and whose encoder yields `encoded`. */
  const stubCanvas = (context: { drawImage: () => void } | null, encoded: Blob | null) => {
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob: (callback: BlobCallback) => callback(encoded),
    } as unknown as HTMLCanvasElement
    document.createElement = ((tag: string) =>
      tag === 'canvas' ? fakeCanvas : originalCreateElement.call(document, tag)) as typeof document.createElement
    return fakeCanvas
  }

  it('shrinks a large image to cover the thumbnail', async () => {
    const close = stubBitmap(1200, 630)
    const small = new Blob(['webp'], { type: 'image/webp' })
    const canvas = stubCanvas({ drawImage: () => {} }, small)

    expect(await previewThumbnail(photo)).toBe(small)
    expect({ width: canvas.width, height: canvas.height }).toEqual({ width: 366, height: 192 })
    expect(close).toHaveBeenCalled()
  })

  it('keeps the original when the smaller copy is not smaller in bytes', async () => {
    stubBitmap(1200, 630)
    stubCanvas({ drawImage: () => {} }, new Blob(['a png that outweighs the jpeg'], { type: 'image/png' }))

    expect(await previewThumbnail(photo)).toBe(photo)
  })

  it('reports bytes that do not decode as unavailable', async () => {
    globalThis.createImageBitmap = (async () => {
      throw new DOMException('The source image could not be decoded.', 'InvalidStateError')
    }) as unknown as typeof createImageBitmap

    await expect(previewThumbnail(photo)).rejects.toBeInstanceOf(PreviewUnavailableError)
  })

  it('keeps the original when the webview has no createImageBitmap', async () => {
    // @ts-expect-error -- simulating an older webview without the API
    globalThis.createImageBitmap = undefined

    expect(await previewThumbnail(photo)).toBe(photo)
  })

  it('keeps the original when there is no canvas context', async () => {
    const close = stubBitmap(1200, 630)
    stubCanvas(null, null)

    expect(await previewThumbnail(photo)).toBe(photo)
    expect(close).toHaveBeenCalled()
  })

  it('keeps the original when the encoder returns nothing', async () => {
    const close = stubBitmap(1200, 630)
    stubCanvas({ drawImage: () => {} }, null)

    expect(await previewThumbnail(photo)).toBe(photo)
    expect(close).toHaveBeenCalled()
  })

  it('returns a small image unchanged, so a GIF keeps its animation', async () => {
    let closed = false
    globalThis.createImageBitmap = (async () => ({
      width: 64,
      height: 64,
      close: () => {
        closed = true
      },
    })) as unknown as typeof createImageBitmap
    const gif = new Blob(['gif'], { type: 'image/gif' })

    expect(await previewThumbnail(gif)).toBe(gif)
    expect(closed).toBe(true)
  })
})
