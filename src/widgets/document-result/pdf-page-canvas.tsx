/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PDFPageProxy } from 'pdfjs-dist'
import { useContext, useEffect, useEffectEvent, useRef } from 'react'
import { type PageProps, usePageContext } from 'react-pdf'
import { isAbortException, makePageCallback } from 'react-pdf/dist/shared/utils.js'
import StructTree from 'react-pdf/dist/StructTree.js'
import { PdfPageQueue } from './pdf-document'

type PageCanvasProps = Pick<PageProps, 'onRenderSuccess' | 'onRenderError'> & {
  page: PDFPageProxy
  scale: number
  rotate: number
  pixelRatio: number
  renderTextLayer: boolean
}

const PageCanvas = ({ page, scale, rotate, pixelRatio, renderTextLayer, ...callbacks }: PageCanvasProps) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const queue = useContext(PdfPageQueue)
  const onRenderSuccess = useEffectEvent(() => callbacks.onRenderSuccess?.(makePageCallback(page, scale)))
  const onRenderError = useEffectEvent((error: Error) => callbacks.onRenderError?.(error))
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    const shown = page.getViewport({ scale, rotation: rotate })
    const drawn = page.getViewport({ scale: scale * pixelRatio, rotation: rotate })
    canvas.width = drawn.width
    canvas.height = drawn.height
    canvas.style.width = `${Math.floor(shown.width)}px`
    canvas.style.height = `${Math.floor(shown.height)}px`
    canvas.style.visibility = 'hidden'
    let stopped = false
    let task: ReturnType<PDFPageProxy['render']> | undefined
    // The page's turn lasts until its drawing ends, however it ends.
    queue(async () => {
      if (stopped) {
        return
      }
      try {
        // Without a context of the caller's, pdfjs draws the page in the document's renderer.
        task = page.render({ canvas, viewport: drawn })
        await task.promise
      } catch (error) {
        // A page that fails to draw stays blank, as react-pdf's does.
        if (error instanceof Error && !isAbortException(error)) {
          console.error('A PDF page failed to draw', error)
          onRenderError(error)
        }
        return
      } finally {
        // pdfjs keeps a drawn page's decoded contents until asked to free them.
        page.cleanup()
      }
      canvas.style.visibility = ''
      onRenderSuccess()
    })
    return () => {
      stopped = true
      task?.cancel()
      // Zeroing the size frees the canvas's memory at once.
      canvas.width = 0
      canvas.height = 0
    }
  }, [page, scale, rotate, pixelRatio, queue])
  return (
    <canvas
      ref={canvasRef}
      className="react-pdf__Page__canvas"
      dir="ltr"
      style={{ display: 'block', userSelect: 'none' }}
    >
      {renderTextLayer ? <StructTree /> : null}
    </canvas>
  )
}

/**
 * The canvas of a react-pdf Page, for `renderMode="custom"`, drawn in pdfjs's renderer, off this thread, once it is the
 * page's turn in its document's {@link PdfPageQueue}. react-pdf's own canvas hands pdfjs a 2D context, which makes pdfjs
 * draw on this thread, where one slow page freezes the app. Like react-pdf's, it stays hidden until the page is drawn,
 * then calls the Page's `onRenderSuccess`, and holds the page's structure for screen readers.
 */
export const PdfPageCanvas = () => {
  const context = usePageContext()
  // react-pdf renders this only once the page has loaded.
  if (!context?.page) {
    return null
  }
  const {
    page,
    scale,
    rotate,
    devicePixelRatio = window.devicePixelRatio,
    renderTextLayer,
    onRenderSuccess,
    onRenderError,
  } = context
  return (
    <PageCanvas
      page={page}
      scale={scale}
      rotate={rotate}
      pixelRatio={devicePixelRatio}
      renderTextLayer={renderTextLayer}
      onRenderSuccess={onRenderSuccess}
      onRenderError={onRenderError}
    />
  )
}
