/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { pdfDocumentOptions } from '@/files/pdf-limits'
import type { StoredFile } from '@/lib/file-blob-storage'
import { importWhenReachable } from '@/lib/import-when-reachable'

/**
 * pdfjs for the PDF transformers. Its chunk is the PDF viewers' too, and Safari never loads a chunk again once it
 * failed to fetch it, so the import waits for the app's server. One loader for both transformers, so once one has
 * loaded it, the other needs no network.
 */
export const loadPdfjs = importWhenReachable(() => import('pdfjs-dist'))

/** A PDF opened for reading: its document, and two ways to end it. */
export type OpenedPdf<Doc> = {
  document: Promise<Doc>
  /** Closes the document, which waits for its worker to answer. */
  close: () => Promise<void>
  /** Stops the worker at once, ending whatever it was still doing. */
  stop: () => void
}

/** Opens a PDF's bytes. A transformer takes one as a parameter, so a test can hand it a fake document. */
export type OpenPdf<Doc> = (data: ArrayBuffer) => Promise<OpenedPdf<Doc>>

/** Opens a PDF in a pdfjs worker of its own, with the app's {@link pdfDocumentOptions}. */
export const openPdf: OpenPdf<PDFDocumentProxy> = async (data) => {
  const pdfjs = await loadPdfjs()
  // Mirror the viewer's Vite worker-URL pattern so both share one worker build.
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()
  // The task's clean-up waits for its worker to answer, which a worker busy with the document never does, so the worker
  // is created here, where it can be stopped.
  const worker = pdfjs.PDFWorker.create({})
  const task = pdfjs.getDocument({ data, worker, ...pdfDocumentOptions })
  return {
    document: task.promise,
    close: async () => {
      await task.destroy()
      worker.destroy()
    },
    stop: () => {
      worker.destroy()
      // Fails the read's next call. A stopped worker never answers, so the clean-up never finishes and is not awaited.
      void task.destroy()
    },
  }
}

/** How long reading a PDF for the model may take before its worker is stopped. */
export const pdfReadTimeoutMs = 30_000

/**
 * Opens a stored PDF and runs `read` on it, then closes it. Past {@link pdfReadTimeoutMs} the worker is stopped, which
 * ends whatever it was still doing, and the read fails with a reason for the model. Drawing a page runs on this thread,
 * not the worker, so the limit cannot interrupt one long drawing step, such as a Type3 glyph or a tiling pattern.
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
    pdf.stop()
    timeout.reject(
      new Error(`Reading this PDF took over ${pdfReadTimeoutMs / 1000} seconds, the limit, so it was stopped.`),
    )
  }, pdfReadTimeoutMs)
  try {
    return await Promise.race([reading, timeout.promise])
  } finally {
    // The limit covers the clean-up too: after a render fails on this thread, the worker can still be busy with the page.
    if (!outcome.stopped) {
      await Promise.race([pdf.close(), timeout.promise.catch(() => {})])
    }
    clearTimeout(timer)
  }
}
