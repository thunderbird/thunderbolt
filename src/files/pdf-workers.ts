/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Vite ships each `new URL(..., import.meta.url)` file as an asset. Starting a Worker from the URL, not from the
// `new URL` itself, keeps Vite from building the file again as a worker bundle of its own.

/** The script of pdfjs's worker, which parses a PDF. Set it as `GlobalWorkerOptions.workerSrc`. */
export const pdfWorkerUrl = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()

const pdfRendererUrl = new URL('pdfjs-dist/legacy/build/pdf.renderer.min.mjs', import.meta.url).toString()

/** Starts a pdfjs renderer, the worker that draws a PDF's pages off this thread. Its owner terminates it. */
export const createPdfRenderer = () => new Worker(pdfRendererUrl, { type: 'module' })

/**
 * Unloads the fonts pdfjs loaded on this page for the document `docId`, the loading task's `docId`. pdfjs unloads them
 * itself only once its worker answers the document's clean-up, which a worker busy with the document never does.
 * pdfjs names each font `g_<docId>_` and a number.
 */
export const removePdfFonts = (docId: string) => {
  const prefix = `g_${docId}_`
  for (const font of [...document.fonts]) {
    if (font.family.replace(/^"|"$/g, '').startsWith(prefix)) {
      document.fonts.delete(font)
    }
  }
}
