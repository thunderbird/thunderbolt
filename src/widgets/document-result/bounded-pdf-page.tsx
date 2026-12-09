/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useCallback, useState } from 'react'
import { Page, type PageProps, type TextItem, type TextMarkedContent } from 'react-pdf'
import { pagePixelRatio } from '@/files/pdf-limits'

/** The most text items, characters and annotation regions one page's text and annotation layers may hold. */
export type LayerLimits = { textItems: number; textChars: number; annotations: number }

type TextChunk = { items: (TextItem | TextMarkedContent)[] }

/** Whether the rest of a page's text fits `items` items and `chars` characters, stopping the read once it does not. */
const textFits = async (reader: ReadableStreamDefaultReader<TextChunk>, items: number, chars: number) => {
  const { done, value } = await reader.read()
  if (done) {
    return true
  }
  const chunkChars = value.items.reduce((sum, item) => sum + ('str' in item ? item.str.length : 0), 0)
  if (value.items.length > items || chunkChars > chars) {
    // pdfjs refuses to cancel its text stream without an Error as the reason.
    await reader.cancel(new Error('The page has more text than the preview draws'))
    return false
  }
  return textFits(reader, items - value.items.length, chars - chunkChars)
}

/** The elements pdfjs's annotation layer draws for an annotation: one per region it marks, or one for its rectangle. */
const annotationRegions = (annotation: { quadPoints?: ArrayLike<number> }) =>
  Math.max(1, Math.ceil((annotation.quadPoints?.length ?? 0) / 8))

type BoundedPdfPageProps = Omit<
  PageProps,
  'devicePixelRatio' | 'renderMode' | 'onLoadSuccess' | 'filterAnnotations' | 'pageNumber'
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
 * the page's height at `width`, then draws it at the pixel ratio that fits.
 */
export const BoundedPdfPage = ({ maxPixels, layerLimits, onLayerLeftOut, ...props }: BoundedPdfPageProps) => {
  const [pixelRatio, setPixelRatio] = useState<number>()
  const [textFitsLimits, setTextFitsLimits] = useState<boolean>()
  const { pageNumber } = props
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
      renderMode={pixelRatio === undefined ? 'none' : 'canvas'}
      devicePixelRatio={pixelRatio}
      renderTextLayer={layerLimits ? (textFitsLimits ?? false) : props.renderTextLayer}
      filterAnnotations={filterAnnotations}
      onLoadSuccess={async (page) => {
        setPixelRatio(pagePixelRatio(page.width, page.height, window.devicePixelRatio, maxPixels))
        if (!layerLimits) {
          return
        }
        const text = page.streamTextContent({ includeMarkedContent: true }).getReader()
        // A page whose text can no longer be read, as when the panel closes, draws no text layer.
        const fits = await textFits(text, layerLimits.textItems, layerLimits.textChars).catch(() => false)
        setTextFitsLimits(fits)
        if (!fits) {
          onLayerLeftOut?.(pageNumber)
        }
      }}
    />
  )
}
