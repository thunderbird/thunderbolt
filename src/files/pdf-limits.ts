/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { maxPicturePixels } from '@/office/raster-pixels'

/**
 * Options for every pdfjs document the app opens. A picture whose declared size passes the Office preview's pixel
 * limit is left out, and no function in the PDF is compiled into code. The declared size is not what a JPEG, JPX or
 * JBIG2 stream decodes to, so this bounds no memory: only stopping the worker does.
 */
export const pdfDocumentOptions = { maxImageSize: maxPicturePixels, isEvalSupported: false }

/** The most pixels one page's canvas may hold: about 64 MB of bitmap, the largest canvas Safari draws. */
export const maxPageCanvasPixels = 2 ** 24

/** The canvas pixels the side panel shares among the pages it draws at once: about 256 MB of bitmap. */
export const maxPreviewCanvasPixels = 2 ** 26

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
