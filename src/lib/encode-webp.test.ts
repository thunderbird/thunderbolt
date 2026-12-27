/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { encodeImage, encodeWebp } from './encode-webp'

const bitmap = { width: 400, height: 300, close: () => {} } as unknown as ImageBitmap
const encoded = new Blob(['webp'], { type: 'image/webp' })

describe('encodeWebp', () => {
  const originalOffscreenCanvas = globalThis.OffscreenCanvas
  const originalCreateElement = document.createElement
  afterEach(() => {
    globalThis.OffscreenCanvas = originalOffscreenCanvas
    document.createElement = originalCreateElement
  })

  /** An OffscreenCanvas whose 2D context is `context`; records its size and the encode options. */
  const stubOffscreenCanvas = (context: { drawImage: () => void } | null) => {
    const created: { width: number; height: number; options?: ImageEncodeOptions }[] = []
    globalThis.OffscreenCanvas = class {
      private readonly record: (typeof created)[number]
      constructor(width: number, height: number) {
        this.record = { width, height }
        created.push(this.record)
      }
      getContext = () => context
      convertToBlob = async (options: ImageEncodeOptions) => {
        this.record.options = options
        return encoded
      }
    } as unknown as typeof OffscreenCanvas
    return created
  }

  it('draws at the requested size and encodes WebP at the given quality on an OffscreenCanvas', async () => {
    const drawImage = mock(() => {})
    const created = stubOffscreenCanvas({ drawImage })

    expect(await encodeWebp(bitmap, 200, 150, 0.8)).toBe(encoded)
    expect(created).toEqual([{ width: 200, height: 150, options: { type: 'image/webp', quality: 0.8 } }])
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 200, 150)
  })

  it('encodes the requested type with encodeImage', async () => {
    const created = stubOffscreenCanvas({ drawImage: () => {} })

    await encodeImage(bitmap, 200, 150, 'image/jpeg', 0.85)
    expect(created[0].options).toEqual({ type: 'image/jpeg', quality: 0.85 })
  })

  it('throws when the OffscreenCanvas has no 2D context', async () => {
    stubOffscreenCanvas(null)

    await expect(encodeWebp(bitmap, 200, 150, 0.8)).rejects.toThrow('2D context unavailable')
  })

  describe('without OffscreenCanvas', () => {
    /** A `<canvas>` element whose encoder yields `result`. */
    const stubCanvasElement = (result: Blob | null) => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => {} }),
        toBlob: mock((callback: BlobCallback, _type?: string, _quality?: number) => callback(result)),
      }
      // @ts-expect-error -- simulating a webview without OffscreenCanvas
      globalThis.OffscreenCanvas = undefined
      document.createElement = ((tag: string) =>
        tag === 'canvas' ? canvas : originalCreateElement.call(document, tag)) as typeof document.createElement
      return canvas
    }

    it('encodes WebP on a canvas element', async () => {
      const canvas = stubCanvasElement(encoded)

      expect(await encodeWebp(bitmap, 200, 150, 0.8)).toBe(encoded)
      expect({ width: canvas.width, height: canvas.height }).toEqual({ width: 200, height: 150 })
      expect(canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.8)
    })

    it('throws when the encoder returns nothing', async () => {
      stubCanvasElement(null)

      await expect(encodeWebp(bitmap, 200, 150, 0.8)).rejects.toThrow('toBlob returned null')
    })
  })
})
