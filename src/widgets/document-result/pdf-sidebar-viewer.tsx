/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { PreviewNotice } from '@/components/preview-notice'
import { useHttpClient } from '@/contexts'
import {
  maxPreviewAnnotations,
  maxPreviewCanvasPixels,
  maxPreviewTextChars,
  maxPreviewTextItems,
} from '@/files/pdf-limits'
import { useFormatters } from '@/i18n/use-formatters'
import { FileText, type LucideIcon, Presentation } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import 'react-pdf/dist/Page/AnnotationLayer.css'
import 'react-pdf/dist/Page/TextLayer.css'
import { BoundedPdfPage } from './bounded-pdf-page'
import { DocumentPreviewFrame } from './document-preview-frame'
import { PdfDocument } from './pdf-document'
import { type FileType, getFileType } from './file-type'
import type { DocumentSnapshot } from './snapshot'
import { SnapshotPages } from './snapshot-pages'
import { useDocumentBlob, useLocalDocumentBlob, type DocumentBlobState } from './use-document-blob'

/** Pages the panel draws at once. Each holds a canvas and a text layer, and a small PDF can claim any number of pages. */
export const maxPreviewPages = 50

/**
 * The pages the panel draws: the first ones or, for a later page it opens at, that page and the ones after it. A page
 * the PDF does not have opens at the start.
 */
export const previewPageNumbers = (numPages: number, initialPage = 1): number[] => {
  const first =
    initialPage > maxPreviewPages && initialPage <= numPages ? Math.min(initialPage, numPages - maxPreviewPages + 1) : 1
  return Array.from({ length: Math.min(numPages, maxPreviewPages) }, (_, index) => first + index)
}

type Refusal = Exclude<DocumentSnapshot['kind'], 'pages'>

/** What the panel says in place of a snapshot it refused, for a document and for a deck. */
const refusals = {
  docx: {
    icon: FileText,
    tooLarge: {
      title: msg`This document is too large to preview`,
      body: msg`Download the file to open it in a word processor.`,
    },
    unreadable: {
      title: msg`This document can't be previewed`,
      body: msg`It may be damaged. Download the file to open it in a word processor.`,
    },
    notLoaded: {
      title: msg`The preview couldn't load`,
      body: msg`Check your connection and open the file again, or download it to open it in a word processor.`,
    },
  },
  pptx: {
    icon: Presentation,
    tooLarge: {
      title: msg`This presentation is too large to preview`,
      body: msg`Download the file to open it in a presentation app.`,
    },
    unreadable: {
      title: msg`This presentation can't be previewed`,
      body: msg`It may be damaged. Download the file to open it in a presentation app.`,
    },
    notLoaded: {
      title: msg`The preview couldn't load`,
      body: msg`Check your connection and open the file again, or download it to open it in a presentation app.`,
    },
  },
} satisfies Record<
  'docx' | 'pptx',
  { icon: LucideIcon } & Record<Refusal, { title: MessageDescriptor; body: MessageDescriptor }>
>

type DocumentPreviewProps = {
  fileName: string
  fileType: FileType
  state: DocumentBlobState
  initialPage?: number
}

/**
 * Presentational document preview for the sideview slot: header + download,
 * react-pdf for PDFs, a DOCX's pages or a PPTX's slides in a sandboxed frame (or
 * a refusal past the preview's limits), an image scaled to fit, and a download fallback otherwise. Source-agnostic: the
 * blob lifecycle is resolved by the caller (Haystack-backed or local IndexedDB)
 * and passed in as `state`.
 */
const DocumentPreview = ({ fileName, fileType, state, initialPage }: DocumentPreviewProps) => {
  const { i18n } = useLingui()
  const [numPages, setNumPages] = useState<number | null>(null)

  const onDocumentLoadSuccess = useCallback(({ numPages: pages }: { numPages: number }) => {
    setNumPages(pages)
  }, [])

  useEffect(() => {
    if (!initialPage || !numPages || initialPage > numPages) {
      return
    }
    const timer = setTimeout(() => {
      const el = document.querySelector(`[data-page-number="${initialPage}"]`)
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 100)
    return () => clearTimeout(timer)
  }, [initialPage, numPages])

  return (
    <DocumentPreviewFrame fileName={fileName} state={state}>
      {(ready) => {
        if (ready.snapshot?.kind === 'pages') {
          return <SnapshotPages title={fileName} snapshot={ready.snapshot} />
        }
        if (ready.snapshot) {
          const refusal = refusals[fileType === 'pptx' ? 'pptx' : 'docx']
          const { title, body } = refusal[ready.snapshot.kind]
          return (
            <PreviewNotice icon={refusal.icon} title={i18n._(title)}>
              {i18n._(body)}
            </PreviewNotice>
          )
        }
        // Keyed on the blob's type: it carries the stored mime type, the one the chat's card reads for its thumbnail.
        if (ready.blob.type.startsWith('image/')) {
          return (
            <div className="flex flex-1 items-center justify-center overflow-auto p-4">
              <img src={ready.blobUrl} alt={fileName} className="max-h-full max-w-full object-contain" />
            </div>
          )
        }
        return (
          <div className="flex-1 overflow-auto p-4">
            {fileType === 'pdf' ? (
              // The file's links land in the app document. Like every other external link, they must not open in it.
              <PdfDocument
                file={ready.blobUrl}
                onLoadSuccess={onDocumentLoadSuccess}
                loading={null}
                externalLinkTarget="_blank"
              >
                {numPages && <PreviewPages numPages={numPages} initialPage={initialPage} />}
              </PdfDocument>
            ) : (
              // A workbook from Haystack has no grid here: only a local one opens in the spreadsheet preview.
              <div className="flex h-full items-center justify-center">
                <p className="text-sm text-muted-foreground">
                  <Trans>Preview not available for this file type. Use the download button to view it.</Trans>
                </p>
              </div>
            )}
          </div>
        )
      }}
    </DocumentPreviewFrame>
  )
}

type PreviewPagesProps = {
  numPages: number
  initialPage?: number
}

/**
 * The PDF's pages within {@link maxPreviewPages}, saying which ones when that is not all of them, and saying so when a
 * page is drawn without its text or link layer.
 */
const PreviewPages = ({ numPages: pageCount, initialPage }: PreviewPagesProps) => {
  const formatters = useFormatters()
  const [pagesLeftOut, setPagesLeftOut] = useState<ReadonlySet<number>>(new Set())
  const leaveOut = useCallback(
    (pageNumber: number) =>
      setPagesLeftOut((pages) => (pages.has(pageNumber) ? pages : new Set(pages).add(pageNumber))),
    [],
  )
  const pageNumbers = previewPageNumbers(pageCount, initialPage)
  // Read from the pages shown now: a page from an earlier window may report after it is gone.
  const layerLeftOut = pageNumbers.some((pageNumber) => pagesLeftOut.has(pageNumber))
  const layerLimits = {
    textItems: maxPreviewTextItems / pageNumbers.length,
    textChars: maxPreviewTextChars / pageNumbers.length,
    annotations: maxPreviewAnnotations / pageNumbers.length,
  }
  // The notice's placeholders keep their names so its catalog entry and translations stay the same.
  const first = formatters.number(pageNumbers[0])
  const last = formatters.number(pageNumbers[pageNumbers.length - 1])
  const numPages = formatters.number(pageCount)
  return (
    <>
      {pageNumbers.length < pageCount && (
        <p className="mb-4 text-center text-sm text-muted-foreground">
          <Trans>
            Showing pages {first}–{last} of {numPages}. Download the file to see them all.
          </Trans>
        </p>
      )}
      {layerLeftOut && (
        <p className="mb-4 text-center text-sm text-muted-foreground">
          <Trans>
            Some pages have too much content to select text or open links here. Download the file to use them in full.
          </Trans>
        </p>
      )}
      {pageNumbers.map((pageNumber) => (
        <div key={pageNumber} data-page-number={pageNumber}>
          <BoundedPdfPage
            pageNumber={pageNumber}
            width={500}
            maxPixels={maxPreviewCanvasPixels / pageNumbers.length}
            layerLimits={layerLimits}
            onLayerLeftOut={leaveOut}
            className="mb-4"
          />
        </div>
      ))}
    </>
  )
}

type PdfSidebarViewerProps = {
  fileId: string
  fileName: string
  initialPage?: number
}

/** Preview a Haystack-managed document (fetched from the backend by file id). */
export const PdfSidebarViewer = ({ fileId, fileName, initialPage }: PdfSidebarViewerProps) => {
  const httpClient = useHttpClient()
  const fileType = getFileType(fileName)
  const state = useDocumentBlob(fileId, fileType, httpClient)
  return <DocumentPreview fileName={fileName} fileType={fileType} state={state} initialPage={initialPage} />
}

type LocalPdfSidebarViewerProps = {
  localFileId: string
  fileName: string
  initialPage?: number
}

/** Preview a locally-uploaded attachment (read from IndexedDB, never the backend). */
export const LocalPdfSidebarViewer = ({ localFileId, fileName, initialPage }: LocalPdfSidebarViewerProps) => {
  const fileType = getFileType(fileName)
  const state = useLocalDocumentBlob(localFileId, fileType)
  return <DocumentPreview fileName={fileName} fileType={fileType} state={state} initialPage={initialPage} />
}
