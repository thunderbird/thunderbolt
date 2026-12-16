/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { pdfDocumentOptions } from '@/files/pdf-limits'
import { createPdfRenderer, pdfWorkerUrl, removePdfFonts } from '@/files/pdf-workers'
import type { PdfDocumentParameters } from '@/files/pdfjs'
import type { StoredFile } from '@/lib/file-blob-storage'
import { importWhenReachable } from '@/lib/import-when-reachable'

/**
 * pdfjs for the PDF transformers. Its chunk is the PDF viewers' too, and Safari never loads a chunk again once it
 * failed to fetch it, so the import waits for the app's server. One loader for both transformers, so once one has
 * loaded it, the other needs no network. Vite resolves `pdfjs-dist` to `src/files/pdfjs.ts`.
 */
export const loadPdfjs = importWhenReachable(() => import('pdfjs-dist'))

/** A PDF opened for reading: its document, and two ways to end it. */
export type OpenedPdf<Doc> = {
  document: Promise<Doc>
  /** Closes the document, which waits for its worker to answer, then stops its workers. */
  close: () => Promise<void>
  /** Stops the document's workers within {@link pdfStopGraceMs}, ending whatever they were still doing. */
  stop: () => Promise<void>
}

/** Opens a PDF's bytes. A transformer takes one as a parameter, so a test can hand it a fake document. */
export type OpenPdf<Doc> = (data: ArrayBuffer) => Promise<OpenedPdf<Doc>>

/** How long a stopped document's worker gets to answer its clean-up, which unloads the document's fonts. */
export const pdfStopGraceMs = 1_000

/**
 * Opens a PDF with the app's {@link pdfDocumentOptions}, in a pdfjs worker of its own that parses it and, when
 * `drawsPages`, a renderer of its own that draws its pages. pdfjs's clean-up waits for the worker to answer, which a
 * worker busy with the document never does, and it never stops a renderer it did not start, so both are created here,
 * where they can be stopped. Without a renderer of the caller's, pdfjs starts none.
 */
export const openPdf = async (data: ArrayBuffer, { drawsPages = false } = {}): Promise<OpenedPdf<PDFDocumentProxy>> => {
  const pdfjs = await loadPdfjs()
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  // The renderer first: if it fails to start, no worker is left running.
  const renderer = drawsPages ? createPdfRenderer() : undefined
  const worker = pdfjs.PDFWorker.create({})
  const params: PdfDocumentParameters = { data, worker, renderer, ...pdfDocumentOptions }
  const task = pdfjs.getDocument(params)
  const end = () => {
    renderer?.terminate()
    worker.destroy()
    removePdfFonts(task.docId)
  }
  return {
    document: task.promise,
    close: async () => {
      try {
        await task.destroy()
      } finally {
        end()
      }
    },
    stop: async () => {
      // The clean-up cancels the pages being drawn and fails the read's next call. Past the grace it is not awaited.
      try {
        await Promise.race([task.destroy(), new Promise((resolve) => setTimeout(resolve, pdfStopGraceMs))])
      } finally {
        end()
      }
    },
  }
}

/** How long reading a PDF for the model may take before its workers are stopped. */
export const pdfReadTimeoutMs = 30_000

/**
 * Opens a stored PDF and runs `read` on it, then closes it. Past {@link pdfReadTimeoutMs} the document's workers are
 * stopped, which ends whatever they were still doing, even a long step drawing one page, and the read fails with a
 * reason for the model.
 */
export const readPdf = async <Doc, T>(
  file: StoredFile,
  open: OpenPdf<Doc>,
  read: (doc: Doc) => Promise<T>,
): Promise<T> => {
  const pdf = await open(await file.blob.arrayBuffer())
  const reading = pdf.document.then(read)
  // Once the worker is stopped the read can still fail, with no one waiting for it.
  reading.catch(() => {})
  const timeout = Promise.withResolvers<never>()
  const outcome = { stopped: false }
  const timer = setTimeout(() => {
    outcome.stopped = true
    // The workers are stopped even when the clean-up fails, and the read fails with the reason below either way.
    pdf.stop().catch(() => {})
    timeout.reject(
      new Error(`Reading this PDF took over ${pdfReadTimeoutMs / 1000} seconds, the limit, so it was stopped.`),
    )
  }, pdfReadTimeoutMs)
  try {
    return await Promise.race([reading, timeout.promise])
  } finally {
    try {
      // The limit covers the clean-up too: after a page fails to draw, the worker can still be busy with it.
      if (!outcome.stopped) {
        await Promise.race([pdf.close(), timeout.promise.catch(() => {})])
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
