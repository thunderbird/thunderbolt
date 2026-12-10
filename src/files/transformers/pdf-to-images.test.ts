/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { StoredFile } from '@/lib/file-blob-storage'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { OpenPdf } from './load-pdfjs'
import { type ImagePdf, maxPagePixels, pageRenderScale, pdfToImages } from './pdf-to-images'

const file: StoredFile = {
  id: 'pdf-images',
  filename: 'document.pdf',
  mimeType: 'application/pdf',
  size: 3,
  createdAt: 0,
  blob: new Blob(['pdf']),
}

type Page = Awaited<ReturnType<ImagePdf['getPage']>>

/** A page `width` by `height` points that renders by calling `render`. */
const pageOf = (width: number, height: number, render: Page['render']): Page => ({
  getViewport: ({ scale }) => ({ width: width * scale, height: height * scale }),
  render,
  cleanup: () => {},
})

/** A document of `numPages` copies of `page`, and an `open` that hands it over. */
const documentOf = (numPages: number, page: () => Promise<Page>) => {
  const getPage = mock(page)
  const close = mock(async () => {})
  const doc: ImagePdf = { numPages, getPage }
  const open: OpenPdf<ImagePdf> = async () => ({ document: Promise.resolve(doc), close, stop: mock() })
  return { open, getPage, close }
}

/** A drawing in pdfjs's renderer that settles with `promise`. */
const rendered = (promise = Promise.resolve()) => ({
  promise,
  isWorkerRendering: true,
  onContinue: () => {},
  cancel: () => {},
})

describe('pdfToImages', () => {
  let context: ReturnType<typeof spyOn>
  let dataUrl: ReturnType<typeof spyOn>

  beforeEach(() => {
    context = spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    dataUrl = spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,png')
  })
  afterEach(() => {
    context.mockRestore()
    dataUrl.mockRestore()
  })

  it("leaves drawing to pdfjs's renderer, giving it only the canvas, and still closes the document", async () => {
    const render = mock((_params: Parameters<Page['render']>[0]) => rendered())
    const { open, close } = documentOf(1, async () => pageOf(100, 200, render))

    expect((await pdfToImages(file, open)).images).toHaveLength(1)
    expect(render.mock.calls).toEqual([
      [{ canvas: expect.any(HTMLCanvasElement), viewport: { width: 200, height: 400 } }],
    ])
    expect(context).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('keeps the ten-page limit and closes the document after rendering', async () => {
    const { open, getPage, close } = documentOf(12, async () => pageOf(100, 200, () => rendered()))

    const result = await pdfToImages(file, open)

    expect(result.images).toEqual(
      Array.from({ length: 10 }, () => ({ mimeType: 'image/png', dataUrl: 'data:image/png;base64,png' })),
    )
    expect(getPage).toHaveBeenCalledTimes(10)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('renders a letter page at twice its size, and a page claiming 10 m square within the pixel limit', async () => {
    const canvases: { width: number; height: number }[] = []
    const render: Page['render'] = ({ viewport }) => {
      canvases.push({ width: viewport.width, height: viewport.height })
      return rendered()
    }
    const pages = [pageOf(612, 792, render), pageOf(28_346, 28_346, render)]
    const { open } = documentOf(2, async () => pages.shift() ?? pageOf(1, 1, render))

    await pdfToImages(file, open)

    expect(canvases[0]).toEqual({ width: 1224, height: 1584 })
    expect(canvases[1].width * canvases[1].height).toBeCloseTo(maxPagePixels, -1)
  })

  it("frees each page's decoded contents once its image is made, before the next page draws", async () => {
    const log: string[] = []
    dataUrl.mockImplementation(() => {
      log.push('encode')
      return 'data:image/png;base64,png'
    })
    const page = {
      ...pageOf(100, 200, () => {
        log.push('draw')
        return rendered()
      }),
      cleanup: () => log.push('clean up'),
    }
    const { open } = documentOf(2, async () => page)

    await pdfToImages(file, open)

    expect(log).toEqual(['draw', 'encode', 'clean up', 'draw', 'encode', 'clean up'])
  })

  it('stops a page pdfjs would draw on the main thread before it draws, and tells the model', async () => {
    const drawHere = mock()
    const drawn = Promise.withResolvers<void>()
    const notSet = (_next: () => void) => {}
    const task = {
      promise: drawn.promise,
      isWorkerRendering: false,
      onContinue: notSet,
      cancel: mock(() => drawn.reject(new Error('Rendering cancelled'))),
    }
    const drawOnThisThread = () => {
      drawHere()
      drawn.resolve()
    }
    // Once its renderer has failed, pdfjs asks `onContinue`, when set, before each step it draws on the main thread.
    const render = () => {
      queueMicrotask(() => (task.onContinue === notSet ? drawOnThisThread() : task.onContinue(drawOnThisThread)))
      return task
    }
    const { open, close } = documentOf(2, async () => pageOf(100, 200, render))

    await expect(pdfToImages(file, open)).rejects.toThrow(
      'Page 1 of this PDF could not be drawn off the main thread, so its pages were not turned into images.',
    )
    expect(drawHere).not.toHaveBeenCalled()
    expect(task.cancel).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it.each(['page', 'render', 'encode'] as const)(
    'closes the document when %s fails without replacing the error',
    async (failure) => {
      const error = new Error(`${failure} failed`)
      dataUrl.mockImplementation(() => {
        throw error
      })
      const { open, close } = documentOf(1, async () => {
        if (failure === 'page') {
          throw error
        }
        return pageOf(100, 200, () => rendered(failure === 'render' ? Promise.reject(error) : Promise.resolve()))
      })

      await expect(pdfToImages(file, open)).rejects.toBe(error)
      expect(close).toHaveBeenCalledTimes(1)
    },
  )
})

describe('pageRenderScale', () => {
  it('renders at twice the size up to the pixel limit, and smaller past it', () => {
    expect(pageRenderScale(612, 792)).toBe(2)
    expect(pageRenderScale(10_000, 10_000)).toBeCloseTo(Math.sqrt(maxPagePixels) / 10_000)
  })
})
