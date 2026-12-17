/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PDFPageProxy } from 'pdfjs-dist'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Page, type PageProps, type TextItem, type TextMarkedContent } from 'react-pdf'
import { pagePixelRatio } from '@/files/pdf-limits'
import { PdfPageQueue } from './pdf-document'
import { PdfPageCanvas } from './pdf-page-canvas'

/** The most text items, characters and annotation regions one page's text and annotation layers may hold. */
export type LayerLimits = { textItems: number; textChars: number; annotations: number }

type TextReader = ReadableStreamDefaultReader<{ items: (TextItem | TextMarkedContent)[] }>

/**
 * Ends a text read. A pending read then ends at once; the cancel itself is not awaited, as pdfjs answers it only once
 * its worker is free. pdfjs refuses to cancel its text stream without an Error as the reason.
 */
const stopReading = (reader: TextReader, reason: string) => void reader.cancel(new Error(reason)).catch(() => {})

/**
 * Whether the rest of a page's text fits `items` items and `chars` characters, stopping the read once it does not.
 * False once `signal` aborts.
 */
const textFits = async (reader: TextReader, items: number, chars: number, signal: AbortSignal): Promise<boolean> => {
  const { done, value } = await reader.read()
  if (signal.aborted) {
    return false
  }
  if (done) {
    return true
  }
  const chunkChars = value.items.reduce((sum, item) => sum + ('str' in item ? item.str.length : 0), 0)
  if (value.items.length > items || chunkChars > chars) {
    stopReading(reader, 'The page has more text than the preview draws')
    return false
  }
  return textFits(reader, items - value.items.length, chars - chunkChars, signal)
}

/**
 * Whether a page's text fits `limits`. Reading it makes pdfjs decode all of the page's contents. When `signal` aborts,
 * the read stops and this resolves false. A read that fails rejects.
 */
const pageTextFits = async (page: PDFPageProxy, limits: LayerLimits, signal: AbortSignal) => {
  const reader = page.streamTextContent({ includeMarkedContent: true }).getReader()
  signal.addEventListener('abort', () => stopReading(reader, 'The page left the preview'), { once: true })
  return textFits(reader, limits.textItems, limits.textChars, signal)
}

/** Resolves once `signal` aborts. */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))

/** The elements pdfjs's annotation layer draws for an annotation: one per region it marks, or one for its rectangle. */
const annotationRegions = (annotation: { quadPoints?: ArrayLike<number> }) =>
  Math.max(1, Math.ceil((annotation.quadPoints?.length ?? 0) / 8))

type BoundedPdfPageProps = Omit<
  PageProps,
  | 'devicePixelRatio'
  | 'renderMode'
  | 'customRenderer'
  | 'onLoadSuccess'
  | 'onRenderSuccess'
  | 'onRenderError'
  | 'onGetTextError'
  | 'onRenderTextLayerSuccess'
  | 'onRenderTextLayerError'
  | 'filterAnnotations'
  | 'pageNumber'
> & {
  pageNumber: number
  width: number
  /** The most pixels this page's canvas may hold. */
  maxPixels: number
  /** With limits, the page draws only the text and annotation layers that fit them, and no text until it knows. */
  layerLimits?: LayerLimits
  /** Called with the page's number once it knows it is drawn without its text or annotation layer. */
  onLayerLeftOut?: (pageNumber: number) => void
}

/**
 * react-pdf's Page with its canvas kept within `maxPixels`. It loads the page without drawing it, which gives
 * the page's height at `width`, then draws it at the pixel ratio that fits, in pdfjs's renderer ({@link PdfPageCanvas}).
 */
export const BoundedPdfPage = ({ maxPixels, layerLimits, onLayerLeftOut, ...props }: BoundedPdfPageProps) => {
  const [pixelRatio, setPixelRatio] = useState<number>()
  const [textFitsLimits, setTextFitsLimits] = useState<boolean>()
  // Settles once react-pdf's text layer has read the page's text, or failed to. Created once and never replaced, so
  // its resolve is the same function on every render. Not state: nothing re-renders when it settles.
  const textLayer = useRef<ReturnType<typeof Promise.withResolvers<unknown>>>(null)
  textLayer.current ??= Promise.withResolvers<unknown>()
  const textLayerDone = textLayer.current
  const loadedPage = useRef<PDFPageProxy>(undefined)
  const left = useRef(new AbortController())
  useEffect(() => {
    const controller = new AbortController()
    left.current = controller
    return () => controller.abort()
  }, [])
  const { pageNumber } = props
  const queue = useContext(PdfPageQueue)
  // Read in the document's queue after the page has drawn, so one page's decoded contents are held at a time. A page
  // that leaves ends its turn at once.
  const checkText = async (signal: AbortSignal) => {
    const page = loadedPage.current
    if (signal.aborted || !layerLimits || !page || textFitsLimits !== undefined) {
      return
    }
    const read = await pageTextFits(page, layerLimits, signal).then(
      (fits) => ({ fits }),
      (error) => ({ fits: false, error }),
    )
    if (signal.aborted) {
      return
    }
    setTextFitsLimits(read.fits)
    // A page whose text cannot be read draws no text layer either, but it is not a page with too much content.
    if ('error' in read) {
      console.error("A PDF page's text could not be read", read.error)
      return
    }
    if (!read.fits) {
      onLayerLeftOut?.(pageNumber)
      return
    }
    // react-pdf's text layer reads the text twice more, so the turn lasts until it has.
    await Promise.race([textLayerDone.promise, aborted(signal)])
  }
  const queueTextCheck = () => {
    const { signal } = left.current
    queue(() => checkText(signal))
  }
  const maxAnnotations = layerLimits?.annotations
  // Kept stable: react-pdf draws the annotation layer again whenever this function changes.
  const filterAnnotations = useCallback<NonNullable<PageProps['filterAnnotations']>>(
    ({ annotations }) => {
      if (maxAnnotations === undefined) {
        return annotations
      }
      const regions = annotations.reduce((sum: number, annotation) => sum + annotationRegions(annotation), 0)
      if (regions <= maxAnnotations) {
        return annotations
      }
      onLayerLeftOut?.(pageNumber)
      return []
    },
    [maxAnnotations, onLayerLeftOut, pageNumber],
  )
  return (
    <Page
      {...props}
      renderMode={pixelRatio === undefined ? 'none' : 'custom'}
      customRenderer={PdfPageCanvas}
      devicePixelRatio={pixelRatio}
      renderTextLayer={layerLimits ? (textFitsLimits ?? false) : props.renderTextLayer}
      filterAnnotations={filterAnnotations}
      onLoadSuccess={(page) => {
        loadedPage.current = page
        setPixelRatio(pagePixelRatio(page.width, page.height, window.devicePixelRatio, maxPixels))
      }}
      onRenderSuccess={queueTextCheck}
      onRenderError={queueTextCheck}
      // Stable, unlike a new function each render, which would make react-pdf draw the text layer again.
      onGetTextError={textLayerDone.resolve}
      onRenderTextLayerSuccess={textLayerDone.resolve}
      onRenderTextLayerError={textLayerDone.resolve}
    />
  )
}
