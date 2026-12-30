/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
import DocumentContext from 'react-pdf/dist/DocumentContext.js'
import LinkService from 'react-pdf/dist/LinkService.js'
import { ContentViewProvider } from '@/content-view/context'
import { HttpClientProvider } from '@/contexts'
import { docxMime, pptxMime } from '@/files/transformers'
import * as download from '@/lib/download'
import * as attachmentStorage from '@/lib/file-blob-storage'
import { createClient } from '@/lib/http'
import { stubAppServer } from '@/test-utils/app-server'
import { expectSampleDocxPreview, waitForPreviewFrame } from '@/test-utils/docx-preview'
import { fakeDocumentFonts, fakeWorkers, pdfAssetOptions } from '@/test-utils/pdf-fakes'
import { sampleDocx } from '@/test-utils/sample-docx'
import { parseXmlWithXmlDom } from '@/test-utils/xml-dom-parser'
import { getClock } from '@/testing-library'
import { BoundedPdfPage } from './bounded-pdf-page'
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

/** A link annotation as pdfjs hands it over, marking `regions` regions of the page. */
const link = (regions = 1) => ({
  annotationType: 2,
  subtype: 'Link',
  id: 'link',
  rect: [30, 570, 300, 600],
  url: 'https://example.invalid/',
  borderStyle: { width: 0 },
  quadPoints: new Float32Array(regions * 8),
})

/**
 * A 500 by 650 page for react-pdf, whose text arrives in `text` chunks, that holds `annotations` and whose drawing
 * settles with `drawn`. As pdfjs's do, its text stream refuses to cancel without an Error as the reason, and a drawing
 * it cancels fails. A page whose text `stalls` never sends its text nor answers a cancel, as a busy worker does. A page
 * whose text `fails` throws when its text stream opens, or errors the stream while it is read.
 * react-pdf's text layer reads the whole text once `textLoaded` settles. Its drawing and clean-up go in `log`.
 */
const fakePage = ({
  text = [],
  annotations = [],
  drawn = Promise.resolve(),
  stalls = false,
  fails,
  textLoaded = Promise.resolve(),
  log = [],
  name = '',
}: {
  text?: string[][]
  annotations?: object[]
  drawn?: Promise<void>
  stalls?: boolean
  fails?: 'opening' | 'reading'
  textLoaded?: Promise<void>
  log?: string[]
  name?: string
}) => {
  const read = { streams: 0, chunks: 0, cancelled: false }
  const viewport = {
    width: 500,
    height: 650,
    scale: 1,
    rotation: 0,
    rawDims: { pageWidth: 500, pageHeight: 650, pageX: 0, pageY: 0 },
    transform: [1, 0, 0, -1, 0, 650],
    clone: () => viewport,
  }
  const chunk = (strings: string[]) => ({
    items: strings.map((str) => ({
      str,
      dir: 'ltr',
      transform: [12, 0, 0, 12, 30, 600],
      fontName: 'f',
      hasEOL: false,
    })),
    styles: { f: { fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2, vertical: false } },
  })
  const page = {
    rotate: 0,
    view: [0, 0, 500, 650],
    getViewport: () => viewport,
    render: mock((_params: { canvas: HTMLCanvasElement }) => {
      log.push(`draw ${name}`)
      const drawing = Promise.withResolvers<void>()
      drawn.then(drawing.resolve, drawing.reject)
      const cancelled = Object.assign(new Error('Rendering cancelled'), { name: 'RenderingCancelledException' })
      return { promise: drawing.promise, cancel: () => drawing.reject(cancelled) }
    }),
    cleanup: () => {
      log.push(`clean up ${name}`)
      return true
    },
    getStructTree: async () => null,
    getTextContent: async () => {
      await textLoaded
      return chunk(text.flat())
    },
    streamTextContent: () => {
      read.streams++
      if (fails === 'opening') {
        throw new Error('The text stream could not open')
      }
      return new ReadableStream({
        pull: (controller) => {
          if (stalls) {
            return new Promise<void>(() => {})
          }
          if (fails === 'reading') {
            controller.error(new Error('The text could not be read'))
            return
          }
          const strings = text[read.chunks]
          if (!strings) {
            controller.close()
            return
          }
          read.chunks++
          controller.enqueue(chunk(strings))
        },
        cancel: (reason) => {
          if (!(reason instanceof Error)) {
            throw new Error('cancel must have a valid reason')
          }
          read.cancelled = true
          return stalls ? new Promise<void>(() => {}) : undefined
        },
      })
    },
    getAnnotations: async () => annotations,
  }
  return { page, read }
}

type FakePage = ReturnType<typeof fakePage>['page']

/** A react-pdf document context whose pages are `pages`, in order, loading them as the app's documents do. */
const documentContext = (pages: FakePage[]) => {
  // A pdfjs document holds a worker connection; the panel reads only these members of it here.
  const pdf: PDFDocumentProxy = Object.create(null, {
    numPages: { value: pages.length },
    getPage: { value: async (pageNumber: number) => pages[pageNumber - 1] },
    loadingTask: { value: { docId: 'd9', destroy: async () => {} } },
  })
  return { pdf, linkService: new LinkService(), registerPage: () => {}, unregisterPage: () => {}, suspense: false }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await tick()
  }
}

/** Watches what the PDF preview logs about pages that failed, and returns a function that lists those messages. */
const watchPageFailures = () => {
  const logged = spyOn(console, 'error')
  logged.mockClear()
  return () => logged.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('PDF page'))
}

describe('BoundedPdfPage', () => {
  afterEach(cleanup)
  // pdfjs's text layer measures its text on a canvas, which the test DOM cannot draw on.
  beforeAll(() => {
    const measuring = {
      canvas: { width: 0, height: 0 },
      font: '',
      measureText: (text: string) => ({ width: text.length * 6, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 2 }),
    }
    spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(measuring as CanvasRenderingContext2D)
  })
  afterAll(() => mock.restore())

  const limits = { textItems: 10, textChars: 100, annotations: 5 }

  const renderPage = (page: FakePage, onLayerLeftOut = mock()) =>
    render(
      <DocumentContext.Provider value={documentContext([page])}>
        <BoundedPdfPage
          pageNumber={1}
          width={500}
          maxPixels={2 ** 20}
          layerLimits={limits}
          onLayerLeftOut={onLayerLeftOut}
        />
      </DocumentContext.Provider>,
    ).container

  test('draws a page with more text than its limit without the text layer, keeps its link, and says so', async () => {
    const leftOut = mock()
    const { page, read } = fakePage({ text: [['a'.repeat(60)], ['b'.repeat(60)], ['c'], ['d']], annotations: [link()] })
    const container = renderPage(page, leftOut)
    await settle()

    expect(container.querySelector('canvas')).not.toBeNull()
    expect(container.querySelector('.react-pdf__Page__textContent')).toBeNull()
    expect(container.querySelectorAll('.linkAnnotation')).toHaveLength(1)
    expect(leftOut.mock.calls).toEqual([[1]])
    expect(read.chunks).toBe(2)
  })

  test('draws a page with more text items than its limit without the text layer, even when they are empty', async () => {
    const empty = Array.from({ length: 6 }, () => '')
    const container = renderPage(fakePage({ text: [empty, empty] }).page)
    await settle()

    expect(container.querySelector('.react-pdf__Page__textContent')).toBeNull()
  })

  test('counts each region a link marks against the limit, and draws a page past it without links', async () => {
    const leftOut = mock()
    const container = renderPage(fakePage({ annotations: [link(6)] }).page, leftOut)
    await settle()

    expect(container.querySelector('canvas')).not.toBeNull()
    expect(container.querySelector('.react-pdf__Page__textContent')).not.toBeNull()
    expect(container.querySelectorAll('.linkAnnotation')).toHaveLength(0)
    expect(leftOut.mock.calls).toEqual([[1]])
  })

  test("leaves drawing to pdfjs's renderer, giving it only the canvas", async () => {
    const { page } = fakePage({ text: [['A line of text']] })
    const container = renderPage(page)
    await settle()

    expect(page.render).toHaveBeenCalledTimes(1)
    // Keys, not the whole call: a failed match would print the test DOM in full.
    const [[{ canvas, ...rest }]] = page.render.mock.calls
    expect(container.querySelector('canvas')).toBe(canvas)
    expect(Object.keys(rest)).toEqual(['viewport'])
  })

  test('keeps both layers of a page within its limits', async () => {
    const leftOut = mock()
    const container = renderPage(fakePage({ text: [['A line of text']], annotations: [link(5)] }).page, leftOut)
    await settle()

    expect(container.querySelector('.react-pdf__Page__textContent')).not.toBeNull()
    expect(container.querySelectorAll('.linkAnnotation')).toHaveLength(1)
    expect(leftOut).not.toHaveBeenCalled()
  })

  test.each(['opening', 'reading'] as const)(
    'draws a page whose text fails on %s without the text layer, keeps its link, logs it, and does not call it too much',
    async (fails) => {
      const pageFailures = watchPageFailures()
      const leftOut = mock()
      const container = renderPage(fakePage({ fails, annotations: [link()] }).page, leftOut)
      await settle()

      expect(container.querySelector('canvas')).not.toBeNull()
      expect(container.querySelector('.react-pdf__Page__textContent')).toBeNull()
      expect(container.querySelectorAll('.linkAnnotation')).toHaveLength(1)
      expect(leftOut).not.toHaveBeenCalled()
      expect(pageFailures()).toEqual(["A PDF page's text could not be read"])
    },
  )

  test('logs a page that fails to draw, and leaves it blank', async () => {
    const pageFailures = watchPageFailures()
    const failed = Promise.reject(new Error('The renderer failed'))
    failed.catch(() => {})
    const container = renderPage(fakePage({ drawn: failed }).page)
    await settle()

    expect(container.querySelector('canvas')?.style.visibility).toBe('hidden')
    expect(pageFailures()).toEqual(['A PDF page failed to draw'])
  })
})

describe('PDF preview in the side panel', () => {
  const workers = fakeWorkers()
  // For the whole block: a closed panel unloads its PDF's fonts after the test that closed it has ended.
  beforeAll(() => {
    fakeDocumentFonts()
  })
  beforeEach(workers.install)
  afterEach(() => {
    cleanup()
    workers.restore()
  })
  afterAll(() => {
    Reflect.deleteProperty(document, 'fonts')
    mock.restore()
  })

  const notice =
    'Some pages have too much content to select text or open links here. Download the file to use them in full.'

  /** A 100-page PDF whose pages `densePages` hold more annotations than a page drawn among 50 may draw. */
  const pdfPages = (densePages: number[]) =>
    Array.from(
      { length: 100 },
      (_, index) =>
        fakePage({ annotations: densePages.includes(index + 1) ? Array(1000).fill({ noHTML: true }) : [] }).page,
    )

  /** Opens `pages` in the side panel at `initialPage`, standing in for pdfjs's loading, which needs a worker. */
  const renderPdf = (pages: FakePage[], initialPage?: number) => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' })
    spyOn(attachmentStorage, 'getAttachment').mockResolvedValue({
      id: 'local-pdf',
      filename: 'links.pdf',
      mimeType: blob.type,
      size: blob.size,
      createdAt: 0,
      blob,
    })
    const { pdf } = documentContext(pages)
    const loadingTask: PDFDocumentLoadingTask = Object.create(null, {
      docId: { value: 'd9' },
      promise: { value: Promise.resolve(pdf) },
      destroyed: { value: false },
      destroy: { value: async () => {} },
    })
    const getDocument = spyOn(pdfjs, 'getDocument').mockReturnValue(loadingTask)
    spyOn(pdfjs.PDFWorker, 'create').mockReturnValue(
      Object.create(null, { promise: { value: Promise.resolve() }, destroy: { value: () => {} } }),
    )
    const viewer = (page?: number) => (
      <ContentViewProvider trackEvent={mock()}>
        <LocalPdfSidebarViewer localFileId="local-pdf" fileName="links.pdf" initialPage={page} />
      </ContentViewProvider>
    )
    const { container, rerender, unmount } = render(viewer(initialPage))
    return { container, getDocument, unmount, openAt: (page: number) => rerender(viewer(page)) }
  }

  test("asks pdfjs for its fonts, character maps, image decoders and colour profiles from the app's own server", async () => {
    const { getDocument } = renderPdf(pdfPages([]))
    await settle()

    expect(getDocument).toHaveBeenCalled()
    for (const [params] of getDocument.mock.calls) {
      expect(params).toMatchObject(pdfAssetOptions)
    }
  })

  test('stops drawing when the panel closes', async () => {
    const { unmount } = renderPdf(pdfPages([]))
    await settle()

    unmount()

    expect(workers.started).toHaveLength(1)
    expect(workers.started[0].terminate).toHaveBeenCalledTimes(1)
  })

  test("draws one page at a time, and reads a page's text once the page is drawn", async () => {
    const firstDrawn = Promise.withResolvers<void>()
    const pages = [
      fakePage({ text: [['One']], drawn: firstDrawn.promise }),
      fakePage({ text: [['Two']] }),
      fakePage({ text: [['Three']] }),
    ]
    renderPdf(pages.map(({ page }) => page))
    await settle()
    expect(pages.map(({ page }) => page.render.mock.calls.length)).toEqual([1, 0, 0])
    expect(pages.map(({ read }) => read.streams)).toEqual([0, 0, 0])

    firstDrawn.resolve()
    await settle()

    expect(pages.map(({ page }) => page.render.mock.calls.length)).toEqual([1, 1, 1])
    expect(pages.every(({ read }) => read.streams > 0)).toBe(true)
  })

  test("reads a page's text only after the pages waiting to draw have drawn", async () => {
    const firstDrawn = Promise.withResolvers<void>()
    const secondDrawn = Promise.withResolvers<void>()
    const pages = [
      fakePage({ text: [['One']], drawn: firstDrawn.promise }),
      fakePage({ text: [['Two']], drawn: secondDrawn.promise }),
    ]
    renderPdf(pages.map(({ page }) => page))
    await settle()

    firstDrawn.resolve()
    await settle()
    expect(pages[1].page.render).toHaveBeenCalledTimes(1)
    expect(pages[0].read.streams).toBe(0)

    secondDrawn.resolve()
    await settle()

    expect(pages.every(({ read }) => read.streams > 0)).toBe(true)
  })

  test('hands the turn to the next page when a page still drawing goes away, and logs nothing', async () => {
    const pageFailures = watchPageFailures()
    const pages = Array.from(
      { length: 100 },
      (_, index) => fakePage({ drawn: index === 0 ? new Promise<void>(() => {}) : undefined }).page,
    )
    const { openAt } = renderPdf(pages)
    await settle()
    expect(pages[1].render).not.toHaveBeenCalled()

    openAt(60)
    await settle()

    expect(pages[50].render).toHaveBeenCalled()
    expect(pageFailures()).toEqual([])
  })

  test("frees a drawn page's decoded contents before the next page draws", async () => {
    const log: string[] = []
    renderPdf([fakePage({ log, name: 'one' }).page, fakePage({ log, name: 'two' }).page])
    await settle()

    expect(log).toEqual(['draw one', 'clean up one', 'draw two', 'clean up two'])
  })

  test('a page that leaves while its text is read hands its turn on at once, and the pages that left read nothing', async () => {
    const pageFailures = watchPageFailures()
    const pages = Array.from({ length: 100 }, (_, index) => fakePage({ text: [['Words']], stalls: index === 0 }))
    const { openAt } = renderPdf(pages.map(({ page }) => page))
    await settle()
    expect(pages[49].page.render).toHaveBeenCalled()
    expect(pages[0].read.streams).toBe(1)

    openAt(60)
    await settle()

    expect(pages[0].read.cancelled).toBe(true)
    expect(pages.slice(1, 50).map(({ read }) => read.streams)).toEqual(Array(49).fill(0))
    expect(pages[50].page.render).toHaveBeenCalled()
    expect(pageFailures()).toEqual([])
  })

  test("reads a page's text for its text layer in its turn, before the next page's text is read", async () => {
    const layerRead = Promise.withResolvers<void>()
    const pages = [fakePage({ text: [['One']], textLoaded: layerRead.promise }), fakePage({ text: [['Two']] })]
    renderPdf(pages.map(({ page }) => page))
    await settle()
    expect(pages.map(({ read }) => read.streams)).toEqual([1, 0])

    layerRead.resolve()
    await settle()

    expect(pages[1].read.streams).toBeGreaterThan(0)
  })

  test('says once that pages are drawn without some layers, and still draws every page', async () => {
    const { container } = renderPdf(pdfPages([1, 2]))
    await settle()

    expect(screen.getAllByText(notice)).toHaveLength(1)
    expect(container.querySelectorAll('canvas')).toHaveLength(maxPreviewPages)
  })

  test('stops saying so once the pages shown all keep their layers', async () => {
    const { openAt } = renderPdf(pdfPages([1]))
    await settle()
    expect(screen.getByText(notice)).toBeInTheDocument()

    openAt(60)
    await settle()

    expect(screen.queryByText(notice)).toBeNull()
  })

  test('says nothing when every page keeps its layers', async () => {
    renderPdf(pdfPages([]))
    await settle()

    expect(screen.queryByText(notice)).toBeNull()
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

  test('shows a notice instead of a preview for an unreadable deck and keeps Download enabled', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { container } = render(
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
      expect(container.querySelector('iframe')).toBeNull()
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
