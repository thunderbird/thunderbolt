/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { StoredFile } from '@/lib/file-blob-storage'
import { type OpenPdf, openPdf, readPdf } from './load-pdfjs'

/**
 * The most pages read for the model. An earlier turn's attachment is read again on every send, and a small PDF can
 * claim any number of pages.
 */
export const maxTextPages = 500

/** The most characters given to the model, about 250,000 tokens: more than a model's context holds. */
export const maxTextChars = 1_000_000

/** The part of a pdfjs document that text extraction reads. */
export type TextPdf = {
  numPages: number
  getPage(pageNumber: number): Promise<{
    getTextContent(): Promise<{ items: ReadonlyArray<{ str: string } | { type: string }> }>
  }>
}

/**
 * Extracts a PDF's embedded text layer via pdfjs (lazy-imported — pdfjs is
 * heavy and only this path needs it). Pages are joined with a blank line so
 * paragraph boundaries survive into the model context. Past {@link maxTextPages}
 * or {@link maxTextChars} the text stops, with a note saying where.
 *
 * Scanned / image-only PDFs carry no text layer and yield little or nothing
 * here — OCR (THU-630) is the fallback for those.
 */
export const pdfToText = (file: StoredFile, open: OpenPdf<TextPdf> = openPdf): Promise<{ text: string }> =>
  readPdf(file, open, async (doc) => {
    const pages: string[] = []
    const read = { chars: 0 }
    for (let pageNum = 1; pageNum <= Math.min(doc.numPages, maxTextPages) && read.chars < maxTextChars; pageNum++) {
      const page = await doc.getPage(pageNum)
      const content = await page.getTextContent()
      const text = content.items.map((item) => ('str' in item ? item.str : '')).join(' ')
      pages.push(text.slice(0, maxTextChars - read.chars))
      read.chars += text.length
    }

    const text = pages.join('\n\n').trim()
    // A scan has no text to stop: an empty result lets the model get the pages as images instead.
    if (!text || (pages.length === doc.numPages && read.chars <= maxTextChars)) {
      return { text }
    }
    return {
      text: `${text}\n\n[The text stops on page ${pages.length} of ${doc.numPages}, at the limit for reading a PDF. Say so if the answer may be in the rest.]`,
    }
  })
