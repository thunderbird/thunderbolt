/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { RenderTask } from 'pdfjs-dist'
import type { StoredFile } from '@/lib/file-blob-storage'
import type { TransformImage } from './index'
import { type OpenPdf, openPdf, readPdf } from './load-pdfjs'

/** Cap pages so a huge scan doesn't blast hundreds of images at the model. */
const maxPages = 10

/** Render scale — 2× keeps small text legible for a vision model. */
const renderScale = 2

/**
 * The most pixels in one rendered page: a letter or A4 page at {@link renderScale} has about 2 million. A page can
 * claim any size, so a larger one is rendered at a lower scale instead.
 */
export const maxPagePixels = 2 ** 22

/** The scale to render a page of this size at, in PDF points, within {@link maxPagePixels}. */
export const pageRenderScale = (width: number, height: number): number =>
  Math.min(renderScale, Math.sqrt(maxPagePixels / (width * height)))

type Size = { width: number; height: number }

type ImageRenderTask = Pick<RenderTask, 'promise' | 'isWorkerRendering' | 'onContinue' | 'cancel'>

/**
 * The part of a pdfjs document that rendering pages reads. Written as methods, which TypeScript compares loosely, so
 * pdfjs's own viewport fits where this says `Size`.
 */
export type ImagePdf = {
  numPages: number
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): Size
    render(params: { canvas: HTMLCanvasElement | null; viewport: Size }): ImageRenderTask
    cleanup(): void
  }>
}

/**
 * Waits for a page drawn in pdfjs's renderer. Resolves false, without drawing it, when pdfjs would draw it on the main
 * thread instead, as it does when its renderer cannot draw: the time limit cannot stop a page drawing there.
 */
const drawnOffMainThread = (task: ImageRenderTask) =>
  new Promise<boolean>((resolve, reject) => {
    // pdfjs calls this before each step of drawing, once it knows where the page draws.
    task.onContinue = (next: () => void) => {
      if (task.isWorkerRendering) {
        next()
        return
      }
      resolve(false)
      task.cancel()
    }
    task.promise.then(() => resolve(true), reject)
  })

/**
 * Rasterizes a PDF's pages to PNG data URLs via pdfjs (lazy-imported — heavy).
 * Used by the "convert to images" remediation when a model can't read the
 * native PDF and text extraction is empty (a scan): the rendered pages go to a
 * vision model as image parts. Capped at {@link maxPages} pages of at most {@link maxPagePixels} pixels each.
 */
export const pdfToImages = (
  file: StoredFile,
  open: OpenPdf<ImagePdf> = (data) => openPdf(data, { drawsPages: true }),
): Promise<{ images: TransformImage[] }> =>
  readPdf(file, open, async (doc) => {
    const images: TransformImage[] = []
    const pageCount = Math.min(doc.numPages, maxPages)
    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      const page = await doc.getPage(pageNum)
      const { width, height } = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: pageRenderScale(width, height) })
      const canvas = document.createElement('canvas')
      canvas.width = viewport.width
      canvas.height = viewport.height
      // Without a context of the caller's, pdfjs draws the page in the document's renderer.
      if (!(await drawnOffMainThread(page.render({ canvas, viewport })))) {
        throw new Error(
          `Page ${pageNum} of this PDF could not be drawn off the main thread, so its pages were not turned into images.`,
        )
      }
      images.push({ mimeType: 'image/png', dataUrl: canvas.toDataURL('image/png') })
      // pdfjs keeps a page's decoded contents until asked to free them.
      page.cleanup()
      // Safari keeps a canvas's memory until it is collected, and caps what all canvases may hold together.
      canvas.width = 0
      canvas.height = 0
    }

    return { images }
  })
