/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { maxPicturePixels } from '@/office/raster-pixels'

/**
 * The folder vite.config.ts serves pdfjs's files from, under the app's base path `base`, as an absolute URL: pdfjs's
 * worker fetches the files itself. `moduleUrl` gives the origin. Built from parameters, which Vite leaves alone: it
 * would look for a literal path among the app's own files.
 */
export const pdfAssetsFolder = (base: string, moduleUrl: string) => new URL(`${base}pdfjs/`, moduleUrl)

// Vite sets the base path; bun's tests run without one.
const pdfAssets = pdfAssetsFolder(import.meta.env.BASE_URL ?? '/', import.meta.url)
// pdfjs needs the closing slash.
const pdfAssetUrl = (folder: string) => new URL(`${folder}/`, pdfAssets).href

/**
 * Options for every pdfjs document the app opens. A picture whose declared size passes the Office preview's pixel
 * limit is left out. The declared size is not what a JPEG, JPX or JBIG2 stream decodes to, so this bounds no memory:
 * only stopping the worker does. pdfjs 6.5 compiles a PDF's PostScript calculator functions to WebAssembly where it
 * can and interprets the rest; it builds no JavaScript from a PDF, so there is no option to turn off.
 *
 * The URLs name pdfjs's support files on the app's own server: the standard fonts, drawn for a font a PDF names but
 * does not embed; the character maps of CJK text; the image decoders; and the colour profile for CMYK colours. pdfjs
 * fetches a file only when a PDF needs it.
 */
export const pdfDocumentOptions = {
  maxImageSize: maxPicturePixels,
  standardFontDataUrl: pdfAssetUrl('standard_fonts'),
  cMapUrl: pdfAssetUrl('cmaps'),
  cMapPacked: true,
  wasmUrl: pdfAssetUrl('wasm'),
  iccUrl: pdfAssetUrl('iccs'),
}

/** The most pixels one page's canvas may hold: about 64 MB of bitmap, the largest canvas Safari draws. */
export const maxPageCanvasPixels = 2 ** 24

/** The canvas pixels the side panel shares among the pages it draws at once: about 256 MB of bitmap. */
export const maxPreviewCanvasPixels = 2 ** 26

/**
 * The text items, characters and annotation regions the side panel's text and link layers share among the pages it
 * draws at once. A link that marks several regions counts once for each. A page past its share is drawn without that
 * layer. A page of small print, a page-sized table and a dense index page each stay within their share, even with 50
 * pages drawn.
 */
export const maxPreviewTextItems = 2 ** 18
export const maxPreviewTextChars = 2 ** 23
export const maxPreviewAnnotations = 2 ** 15

/** The canvas pixels a chat card's thumbnail may hold, a page shown at a few hundred pixels wide. */
export const maxThumbnailCanvasPixels = 2 ** 21

/**
 * The pixel ratio to draw a page at, given its size in CSS pixels: the screen's, or less when the canvas would pass
 * `maxPixels` or {@link maxPageCanvasPixels}. A page can be any shape, so a thin, tall one drawn at a fixed width can ask
 * for a canvas of gigabytes; it is drawn blurrier instead.
 */
export const pagePixelRatio = (
  cssWidth: number,
  cssHeight: number,
  screenPixelRatio: number,
  maxPixels: number,
): number => Math.min(screenPixelRatio, Math.sqrt(Math.min(maxPixels, maxPageCanvasPixels) / (cssWidth * cssHeight)))
