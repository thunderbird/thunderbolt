/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { ContentViewProvider } from '@/content-view/context'
import { HttpClientProvider } from '@/contexts'
import { docxMime, pptxMime } from '@/files/transformers'
import * as download from '@/lib/download'
import * as attachmentStorage from '@/lib/file-blob-storage'
import { createClient } from '@/lib/http'
import { stubAppServer } from '@/test-utils/app-server'
import { expectSampleDocxPreview, waitForPreviewFrame } from '@/test-utils/docx-preview'
import { sampleDocx } from '@/test-utils/sample-docx'
import { parseXmlWithXmlDom } from '@/test-utils/xml-dom-parser'
import { getClock } from '@/testing-library'
import { docxPreviewLimits } from './docx-snapshot'
import { LocalPdfSidebarViewer, maxPreviewPages, PdfSidebarViewer, previewPageNumbers } from './pdf-sidebar-viewer'
import { pptxPreviewLimits } from './pptx-snapshot'
import { snapshotRenderers } from './use-document-blob'

const tick = () => act(async () => void (await getClock().tickAsync(20)))

const haystackClient = (blob: Blob) =>
  createClient({ prefixUrl: 'https://backend.test', fetch: async () => new Response(blob) })

describe('previewPageNumbers', () => {
  const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index)

  test('draws every page of a short PDF', () => {
    expect(previewPageNumbers(12)).toEqual(range(1, 12))
  })

  test('draws the first 50 pages of a PDF claiming 100,000, and of one opened at a page among them', () => {
    expect(previewPageNumbers(100_000)).toEqual(range(1, maxPreviewPages))
    expect(previewPageNumbers(100_000, 30)).toEqual(range(1, maxPreviewPages))
  })

  test('starts at a later page it opens at, ending at the last page when fewer than 50 follow', () => {
    expect(previewPageNumbers(100_000, 200)).toEqual(range(200, 249))
    expect(previewPageNumbers(120, 110)).toEqual(range(71, 120))
  })

  test('draws from the first page when opened at a page past the end', () => {
    expect(previewPageNumbers(10, 60)).toEqual(range(1, 10))
    expect(previewPageNumbers(120, 200)).toEqual(range(1, maxPreviewPages))
  })
})

describe('LocalPdfSidebarViewer', () => {
  afterEach(cleanup)

  test('names the download button', () => {
    render(
      <ContentViewProvider trackEvent={mock()}>
        <LocalPdfSidebarViewer localFileId="missing" fileName="sample.pdf" />
      </ContentViewProvider>,
    )

    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
  })
})

describe('PdfSidebarViewer', () => {
  afterEach(cleanup)

  test('offers Download for a workbook from Haystack, which has no grid here', async () => {
    render(
      <HttpClientProvider httpClient={haystackClient(new Blob([new Uint8Array([1, 2, 3])]))}>
        <ContentViewProvider trackEvent={mock()}>
          <PdfSidebarViewer fileId="file-1" fileName="q1.xlsx" />
        </ContentViewProvider>
      </HttpClientProvider>,
    )
    for (let i = 0; i < 5; i++) {
      await tick()
    }

    expect(
      screen.getByText('Preview not available for this file type. Use the download button to view it.'),
    ).toBeInTheDocument()
  })
})

describe('Image preview in the side panel', () => {
  afterEach(cleanup)
  afterAll(() => mock.restore())

  const renderAttachment = async (blob: Blob, fileName: string) => {
    spyOn(attachmentStorage, 'getAttachment').mockResolvedValue({
      id: 'local-image',
      filename: fileName,
      mimeType: blob.type,
      size: blob.size,
      createdAt: 0,
      blob,
    })
    render(
      <ContentViewProvider trackEvent={mock()}>
        <LocalPdfSidebarViewer localFileId="local-image" fileName={fileName} />
      </ContentViewProvider>,
    )
    for (let i = 0; i < 5; i++) {
      await tick()
    }
  }

  test('shows an attached image, named after the file', async () => {
    await renderAttachment(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'sample.png')

    expect(screen.getByRole('img', { name: 'sample.png' }).getAttribute('src')).toStartWith('blob:')
    expect(screen.queryByText(/Preview not available/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled()
  })

  test('shows an image by its type even when the name has no image extension', async () => {
    await renderAttachment(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }), 'photo')

    expect(screen.getByRole('img', { name: 'photo' })).toBeInTheDocument()
  })
})

describe('DOCX preview in the side panel', () => {
  parseXmlWithXmlDom()
  let docx: Blob

  beforeAll(async () => {
    docx = await sampleDocx()
    // The app's server answers the check made before the renderer is imported.
    stubAppServer()
    spyOn(attachmentStorage, 'getAttachment').mockResolvedValue({
      id: 'local-1',
      filename: 'report.docx',
      mimeType: docxMime,
      size: docx.size,
      createdAt: 0,
      blob: docx,
    })
  })

  afterEach(cleanup)
  afterAll(() => mock.restore())

  test('shows an attached document with its headings, lists, table and picture', async () => {
    render(
      <ContentViewProvider trackEvent={mock()}>
        <LocalPdfSidebarViewer localFileId="local-1" fileName="report.docx" />
      </ContentViewProvider>,
    )

    const frame = await waitForPreviewFrame(() => screen.queryByTitle('report.docx'))
    expect(frame.getAttribute('sandbox')).toBe('')
    expectSampleDocxPreview(frame.srcdoc)
  })

  test('shows a document opened from a document search result', async () => {
    render(
      <HttpClientProvider httpClient={haystackClient(docx)}>
        <ContentViewProvider trackEvent={mock()}>
          <PdfSidebarViewer fileId="file-1" fileName="report.docx" />
        </ContentViewProvider>
      </HttpClientProvider>,
    )

    const frame = await waitForPreviewFrame(() => screen.queryByTitle('report.docx'))
    expect(frame.getAttribute('sandbox')).toBe('')
    expectSampleDocxPreview(frame.srcdoc)
  })

  test('refuses a document past the size limit, and Download still saves it', async () => {
    const bytes = new Uint8Array(docxPreviewLimits.fileBytes + 1)
    const save = spyOn(download, 'downloadFile').mockResolvedValue('report.docx')
    render(
      <HttpClientProvider httpClient={haystackClient(new Blob([bytes], { type: docxMime }))}>
        <ContentViewProvider trackEvent={mock()}>
          <PdfSidebarViewer fileId="file-2" fileName="report.docx" />
        </ContentViewProvider>
      </HttpClientProvider>,
    )
    for (let i = 0; i < 5; i++) {
      await tick()
    }

    expect(screen.getByText('This document is too large to preview')).toBeInTheDocument()
    expect(screen.queryByTitle('report.docx')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await tick()
    expect(save).toHaveBeenCalledWith({ name: 'report.docx', contents: bytes, mimeType: docxMime })
  })

  test('says a document it cannot read cannot be previewed, and Download still works', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    render(
      <HttpClientProvider httpClient={haystackClient(new Blob(['not a document'], { type: docxMime }))}>
        <ContentViewProvider trackEvent={mock()}>
          <PdfSidebarViewer fileId="file-3" fileName="report.docx" />
        </ContentViewProvider>
      </HttpClientProvider>,
    )
    for (let i = 0; i < 5; i++) {
      await tick()
    }

    expect(screen.getByText("This document can't be previewed")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled()
    expect(logged).toHaveBeenCalledTimes(1)
  })
})

describe('PPTX preview in the side panel', () => {
  // The app's server answers the check made before the renderer is imported.
  beforeAll(() => {
    stubAppServer()
  })
  afterEach(cleanup)
  afterAll(() => mock.restore())

  test('refuses a deck past the size limit, and Download still saves it', async () => {
    const bytes = new Uint8Array(pptxPreviewLimits.fileBytes + 1)
    const save = spyOn(download, 'downloadFile').mockResolvedValue('review.pptx')
    try {
      render(
        <HttpClientProvider httpClient={haystackClient(new Blob([bytes], { type: pptxMime }))}>
          <ContentViewProvider trackEvent={mock()}>
            <PdfSidebarViewer fileId="deck-1" fileName="review.pptx" />
          </ContentViewProvider>
        </HttpClientProvider>,
      )
      for (let i = 0; i < 5; i++) {
        await tick()
      }

      expect(screen.getByText('This presentation is too large to preview')).toBeInTheDocument()
      expect(screen.queryByTitle('review.pptx')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Download' }))
      await tick()
      expect(save).toHaveBeenCalledWith({ name: 'review.pptx', contents: bytes, mimeType: pptxMime })
    } finally {
      save.mockRestore()
    }
  })

  test('says a deck it cannot read cannot be previewed, and Download still works', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(
        <HttpClientProvider httpClient={haystackClient(new Blob(['not a deck'], { type: pptxMime }))}>
          <ContentViewProvider trackEvent={mock()}>
            <PdfSidebarViewer fileId="deck-2" fileName="review.pptx" />
          </ContentViewProvider>
        </HttpClientProvider>,
      )
      for (let i = 0; i < 5; i++) {
        await tick()
      }

      expect(screen.getByText("This presentation can't be previewed")).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled()
    } finally {
      logged.mockRestore()
    }
  })

  test('says the preview did not load when its code fails to download, and Download still saves the deck', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const failed = spyOn(snapshotRenderers, 'pptx').mockRejectedValue(
      new TypeError('Failed to fetch dynamically imported module'),
    )
    const save = spyOn(download, 'downloadFile').mockResolvedValue('review.pptx')
    try {
      const bytes = new Uint8Array([1, 2, 3])
      render(
        <HttpClientProvider httpClient={haystackClient(new Blob([bytes], { type: pptxMime }))}>
          <ContentViewProvider trackEvent={mock()}>
            <PdfSidebarViewer fileId="deck-3" fileName="review.pptx" />
          </ContentViewProvider>
        </HttpClientProvider>,
      )
      for (let i = 0; i < 5; i++) {
        await tick()
      }

      expect(screen.getByText("The preview couldn't load")).toBeInTheDocument()
      expect(screen.queryByText(/dynamically imported module/)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Download' }))
      await tick()
      expect(save).toHaveBeenCalledWith({ name: 'review.pptx', contents: bytes, mimeType: pptxMime })
    } finally {
      logged.mockRestore()
      failed.mockRestore()
      save.mockRestore()
    }
  })
})
