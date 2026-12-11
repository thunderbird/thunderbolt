/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Vite resolves `pdfjs-dist` to this module, for react-pdf and the app alike, so both use pdfjs's legacy build and its
// Safari and WebKit support. Keep it free of app imports: in the dev server it is bundled into react-pdf's chunk.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'

export * from 'pdfjs-dist/legacy/build/pdf.mjs'

/** pdfjs's document options, plus a renderer Worker of the caller's own to draw the document's pages in. */
export type PdfDocumentParameters = NonNullable<Parameters<typeof pdfjs.getDocument>[0]> & { renderer?: Worker }

/**
 * pdfjs's `getDocument`, drawing the document's pages in `renderer` when one is given, and on this thread when not.
 * The caller owns the renderer and terminates it, which pdfjs's own clean-up never does. pdfjs takes a renderer from a
 * global list while it opens the document, so the list holds this one only for the call.
 */
export const getDocument = ({ renderer, ...params }: PdfDocumentParameters = {}) => {
  pdfjs.GlobalWorkerOptions.rendererPorts = renderer ? [renderer] : []
  try {
    return pdfjs.getDocument(params)
  } finally {
    pdfjs.GlobalWorkerOptions.rendererPorts = []
  }
}
