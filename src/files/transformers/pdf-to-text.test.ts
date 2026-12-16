/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { StoredFile } from '@/lib/file-blob-storage'
import { describe, expect, it, mock } from 'bun:test'
import type { OpenPdf } from './load-pdfjs'
import { maxTextChars, maxTextPages, pdfToText, type TextPdf } from './pdf-to-text'

const file: StoredFile = {
  id: 'pdf-text',
  filename: 'document.pdf',
  mimeType: 'application/pdf',
  size: 3,
  createdAt: 0,
  blob: new Blob(['pdf']),
}

/** A document of `numPages` pages, each holding the text `textOf` gives it, and an `open` that hands it over. */
const documentOf = (numPages: number, textOf: (pageNumber: number) => string) => {
  const getPage = mock(async (pageNumber: number) => ({
    getTextContent: async () => ({ items: [{ str: textOf(pageNumber) }, { type: 'endMarkedContent' }] }),
  }))
  const close = mock(async () => {})
  const doc: TextPdf = { numPages, getPage }
  const open: OpenPdf<TextPdf> = async () => ({ document: Promise.resolve(doc), close, stop: mock() })
  return { open, getPage, close }
}

describe('pdfToText', () => {
  it('joins the pages with a blank line, then closes the document', async () => {
    const { open, getPage, close } = documentOf(2, (pageNumber) => `Page ${pageNumber}`)

    expect(await pdfToText(file, open)).toEqual({ text: 'Page 1 \n\nPage 2' })
    expect(getPage.mock.calls).toEqual([[1], [2]])
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('reads 500 pages of a PDF claiming 100,000 and tells the model where the text stops', async () => {
    const { open, getPage } = documentOf(100_000, (pageNumber) => `Page ${pageNumber}`)

    const { text } = await pdfToText(file, open)

    expect(getPage).toHaveBeenCalledTimes(maxTextPages)
    expect(text).toStartWith('Page 1 \n\nPage 2 \n\n')
    expect(text).toEndWith(
      'Page 500\n\n[The text stops on page 500 of 100000, at the limit for reading a PDF. Say so if the answer may be in the rest.]',
    )
  })

  it('keeps a million characters, cutting the page that passes them and reading no page after it', async () => {
    const { open, getPage } = documentOf(3, (pageNumber) => String(pageNumber).repeat(600_000))

    const { text } = await pdfToText(file, open)
    const [kept, note] = text.split('\n\n[')

    expect(getPage).toHaveBeenCalledTimes(2)
    // Without the blank line joining the two pages.
    expect(kept.replace('\n\n', '')).toHaveLength(maxTextChars)
    expect(note).toStartWith('The text stops on page 2 of 3,')
  })

  it('returns no text for a 600-page scan, so the model gets its pages as images instead of a note', async () => {
    const { open } = documentOf(600, () => '')

    expect(await pdfToText(file, open)).toEqual({ text: '' })
  })

  it('adds no note to a PDF read in full', async () => {
    const { open } = documentOf(maxTextPages, () => 'a')

    expect((await pdfToText(file, open)).text).not.toContain('[The text stops')
  })
})
