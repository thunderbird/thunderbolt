/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Locator, Page } from '@playwright/test'
import type { PDFPageProxy } from 'pdfjs-dist'
import { importBackup } from './import-backup'
import { PDFDocument, PDFName, PDFString, rgb, StandardFonts } from 'pdf-lib'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { collectPageErrors, loginViaEmailCode, openSidebarOnMobile } from './helpers'
import { contentView, sendAttachment } from './office-preview'
import { expect, test } from './test'

/** The pdfjs renderers running on the page: one for each PDF being shown, which draws its pages off the main thread. */
const pdfRenderers = (page: Page) => page.workers().filter((worker) => worker.url().includes('pdf.renderer'))

/** Collects what pdfjs logs when it cannot reach a renderer and draws on the main thread instead. */
const collectRendererWarnings = (page: Page) => {
  const warnings: string[] = []
  page.on('console', (message) => {
    if (/renderer worker/i.test(message.text())) {
      warnings.push(message.text())
    }
  })
  return warnings
}

declare global {
  // Global augmentation requires declaration merging, which only `interface` supports.
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions
  interface Window {
    /** For each page pdfjs drew since `recordRenderModes`, whether it drew in a renderer. */
    pdfRenderModes?: boolean[]
  }
}

/**
 * Records, for each page pdfjs draws from now on, whether it drew in a renderer (true) or on the main thread (false),
 * and returns a reader for the list. pdfjs logs nothing when it starts no renderer at all, so the warnings alone prove
 * nothing. pdfjs exports no page class, so the app's pdfjs opens a one-page PDF to reach it.
 */
const recordRenderModes = async (page: Page) => {
  const pdf = await PDFDocument.create()
  pdf.addPage([10, 10])
  await page.evaluate(
    async (bytes) => {
      const pdfjsPath = '/src/files/pdfjs.ts'
      const workersPath = '/src/files/pdf-workers.ts'
      const pdfjs = (await import(/* @vite-ignore */ pdfjsPath)) as typeof import('../src/files/pdfjs')
      const { pdfWorkerUrl } = (await import(
        /* @vite-ignore */ workersPath
      )) as typeof import('../src/files/pdf-workers')
      pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
      const task = pdfjs.getDocument({ data: new Uint8Array(bytes) })
      const pages: Pick<PDFPageProxy, 'render'> = Object.getPrototypeOf(await (await task.promise).getPage(1))
      const render = pages.render
      const modes: boolean[] = []
      window.pdfRenderModes = modes
      pages.render = function (this: PDFPageProxy, params) {
        const drawing = render.call(this, params)
        drawing.promise.then(
          () => modes.push(drawing.isWorkerRendering),
          () => {},
        )
        return drawing
      }
      await task.destroy()
    },
    [...(await pdf.save())],
  )
  return () => page.evaluate(() => window.pdfRenderModes)
}

/** A blank canvas is visible before React-PDF sets its width and hides it to draw the page. */
const expectDrawn = async (canvas: Locator) => {
  await expect(canvas).toHaveAttribute('width')
  await expect(canvas).toBeVisible()
}

test('PDF history previews wait for visibility, retain their size, and open normally', async ({ page }) => {
  test.setTimeout(120_000)
  const errors = collectPageErrors(page)
  const email = await loginViaEmailCode(page)
  const pdf = await PDFDocument.create()
  pdf.addPage([500, 650]).drawText('PDF thumbnail regression', { x: 30, y: 580, size: 18 })
  // A page too tall for its share of the panel's canvas budget, and enough short ones to pass the 50-page limit.
  pdf.addPage([500, 3000])
  Array.from({ length: 49 }).forEach(() => pdf.addPage([500, 100]))
  await page.goto('/chats/new')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'preview.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  })
  await expect(page.getByText('preview.pdf', { exact: true })).toBeVisible()
  // Read the ID of the attachment uploaded through the UI so the backup references a real local blob.
  const localFileId = await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const request = indexedDB.open('thunderbolt-files')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const database = request.result
          const read = database.transaction('attachments').objectStore('attachments').getAll()
          read.onsuccess = () => {
            database.close()
            resolve(read.result[0].id)
          }
          read.onerror = () => {
            database.close()
            reject(read.error)
          }
        }
      }),
  )
  const chatId = crypto.randomUUID()
  const messagePrefix = crypto.randomUUID().slice(0, 24)
  const messageId = (index: number) => `${messagePrefix}${index.toString().padStart(12, '0')}`
  const fixture = {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    user: { id: 'pdf-fixture', email },
    tables: {
      chat_threads: [{ id: chatId, title: 'PDF preview history' }],
      chat_messages: Array.from({ length: 80 }, (_, index) => {
        const text = `History message ${index + 1}. ${'Keep this conversation responsive. '.repeat(12)}`
        return {
          id: messageId(index),
          chatThreadId: chatId,
          parentId: index === 0 ? null : messageId(index - 1),
          role: index % 2 === 0 ? 'user' : 'assistant',
          modelId: defaultModelOpus55.id,
          content: text,
          parts: [
            { type: 'text', text },
            ...(index === 20 || index === 40
              ? [
                  {
                    type: 'data-attachment',
                    data: { localFileId, filename: `history-${index}.pdf`, mimeType: 'application/pdf' },
                  },
                ]
              : []),
          ],
        }
      }),
    },
  }
  await importBackup(page, fixture)
  await page.goto('/chats/new')
  await openSidebarOnMobile(page)
  await page.getByRole('button', { name: 'PDF preview history', exact: true }).click()
  await expect(page.locator('[data-message-id]').last()).toBeAttached()
  const card = page.getByTitle('history-20.pdf', { exact: true })
  await expect(card).not.toBeInViewport()
  const before = (await card.boundingBox())!
  await page.waitForTimeout(500)
  await expect(page.locator('.react-pdf__Document')).toHaveCount(0)

  await card.scrollIntoViewIfNeeded()
  await expectDrawn(card.locator('.react-pdf__Page canvas'))
  const after = (await card.boundingBox())!
  // Firefox reports sub-pixel noise (175.99998 vs 176) after scrolling; a real layout shift is far larger.
  expect(after.width).toBeCloseTo(before.width, 1)
  expect(after.height).toBeCloseTo(before.height, 1)
  await expect(page.getByTitle('history-40.pdf', { exact: true }).locator('.react-pdf__Document')).toHaveCount(0)
  const thumbnailRenderers = pdfRenderers(page).length
  expect(thumbnailRenderers).toBeGreaterThan(0)

  await card.click()
  const preview =
    (page.viewportSize()?.width ?? 1280) < 768 ? page.getByRole('dialog') : page.getByTestId('content-view')
  await expect(preview.getByText('history-20.pdf', { exact: true })).toBeVisible()
  await expect(preview.getByText('Showing pages 1–50 of 51. Download the file to see them all.')).toBeVisible()
  // The app's wrapper is a direct child of the document; react-pdf's own page element inside it has the same attribute.
  const previewPages = preview.locator('.react-pdf__Document > [data-page-number]')
  await expect(previewPages).toHaveCount(50)
  await expect(previewPages.last()).toHaveAttribute('data-page-number', '50')
  // At a pixel ratio of 1 the tall page needs 1.5M pixels, over its 2^26 / 50 share of the budget.
  const tallPageCanvas = preview.locator('.react-pdf__Document > [data-page-number="2"] canvas')
  await expectDrawn(tallPageCanvas)
  const canvasPixels = await tallPageCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.width * canvas.height)
  expect(canvasPixels).toBeGreaterThan(0)
  expect(canvasPixels).toBeLessThanOrEqual(2 ** 26 / 50)
  await expect.poll(() => pdfRenderers(page).length).toBe(thumbnailRenderers + 1)
  await preview.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(preview).toBeHidden()
  // Closing the panel stops the renderer that drew its pages.
  await expect.poll(() => pdfRenderers(page).length).toBe(thumbnailRenderers)
  await expect(card.locator('.react-pdf__Page canvas')).toBeVisible()
  await page.locator('[data-message-id]').last().scrollIntoViewIfNeeded()
  await expect(card).not.toBeInViewport()
  await expect(card.locator('.react-pdf__Page canvas')).toHaveCount(1)
  expect(errors).toEqual([])
})

test('the side panel draws a page with too many links without them and says so, while a normal page keeps its link', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const errors = collectPageErrors(page)
  const linkUrl = 'https://example.invalid/from-pdf'
  const pdf = await PDFDocument.create()
  pdf.addPage([500, 650]).drawText('A normal page with a link', { x: 30, y: 580, size: 18 })
  pdf.addPage([500, 650]).drawText('A page with too many links', { x: 30, y: 580, size: 18 })
  const link = pdf.context.register(
    pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [30, 570, 300, 600],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(linkUrl) },
    }),
  )
  const [normalPage, linkedPage] = pdf.getPages()
  normalPage.node.set(PDFName.of('Annots'), pdf.context.obj([link]))
  // The panel draws 50 pages at once, which gives each page its smallest share of links: fewer than a thousand.
  Array.from({ length: 48 }).forEach(() => pdf.addPage([500, 650]))
  linkedPage.node.set(PDFName.of('Annots'), pdf.context.obj(Array(1000).fill(link)))
  await sendAttachment(
    page,
    { name: 'links.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) },
    'A normal page with a link',
  )

  await page.locator('button[title="links.pdf"]').click()
  const preview = contentView(page)
  await expect(
    preview.getByText(
      'Some pages have too much content to select text or open links here. Download the file to use them in full.',
    ),
  ).toBeVisible({ timeout: 30_000 })
  const firstPage = preview.locator('.react-pdf__Document > [data-page-number="1"]')
  const secondPage = preview.locator('.react-pdf__Document > [data-page-number="2"]')
  await expectDrawn(secondPage.locator('canvas'))
  await expect(secondPage.locator('.textLayer')).toBeAttached()
  await expect(secondPage.locator('.linkAnnotation')).toHaveCount(0)
  await expect(firstPage.locator('.textLayer')).toBeAttached()
  const pdfLink = firstPage.locator(`.annotationLayer a[href="${linkUrl}"]`)
  await expect(pdfLink).toBeVisible()
  await page.context().route(linkUrl, (route) => route.fulfill({ body: 'Opened from the PDF' }))
  const opened = page.waitForEvent('popup')
  await pdfLink.click()
  expect((await opened).url()).toBe(linkUrl)
  expect(errors).toEqual([])
})

test('a PDF thumbnail whose code does not load leaves its card and the app up, and the next card draws one', async ({
  page,
}) => {
  await loginViaEmailCode(page)
  await page.goto('/chats/new')
  // The thumbnail is a lazy chunk: the dev server serves its source module, a build its `/assets/` script.
  const thumbnailChunk = /\/pdf-thumbnail[^/]*\.(?:tsx|js)(?:\?|$)/
  await page.route(thumbnailChunk, (route) => route.abort())
  const attachPdf = async (name: string) => {
    const pdf = await PDFDocument.create()
    pdf.addPage([500, 650]).drawText(name, { x: 30, y: 580, size: 18 })
    await page.locator('input[type="file"]').setInputFiles({
      name,
      mimeType: 'application/pdf',
      buffer: Buffer.from(await pdf.save()),
    })
    // The composer's card: the box around the file's preview and its remove button.
    return page.getByRole('button', { name: `Remove ${name}` }).locator('..')
  }

  const failed = page.waitForEvent('requestfailed', (request) => thumbnailChunk.test(request.url()))
  const offlineCard = await attachPdf('offline.pdf')
  await failed
  await expect(offlineCard).toBeVisible()
  await expect(page.locator('textarea')).toBeVisible()
  await expect(offlineCard.locator('.react-pdf__Document')).toHaveCount(0)

  await page.unroute(thumbnailChunk)
  const onlineCard = await attachPdf('online.pdf')
  await expectDrawn(onlineCard.locator('.react-pdf__Page canvas'))
  await expect(page.locator('textarea')).toBeVisible()
})

test("a PDF's thumbnail draws in a renderer that stops with it, and fetches pdfjs's font files only when the PDF needs one", async ({
  page,
}) => {
  const errors = collectPageErrors(page)
  const pdfjsFiles: { path: string; status: number; type: string }[] = []
  page.on('response', (response) => {
    const { pathname } = new URL(response.url())
    if (pathname.startsWith('/pdfjs/')) {
      pdfjsFiles.push({ path: pathname, status: response.status(), type: response.headers()['content-type'] ?? '' })
    }
  })
  const rendererWarnings = collectRendererWarnings(page)
  await loginViaEmailCode(page)
  await page.goto('/chats/new')
  await expect(page.locator('textarea')).toBeVisible()
  expect(pdfjsFiles).toEqual([])
  expect(pdfRenderers(page)).toHaveLength(0)
  const renderModes = await recordRenderModes(page)

  // A PDF names the Symbol font without embedding it, so pdfjs draws it from its own copy of the font.
  const pdf = await PDFDocument.create()
  const symbol = await pdf.embedFont(StandardFonts.Symbol)
  pdf.addPage([500, 650]).drawText('αβγ', { x: 30, y: 580, size: 48, font: symbol })
  await page.locator('input[type="file"]').setInputFiles({
    name: 'symbols.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  })
  const remove = page.getByRole('button', { name: 'Remove symbols.pdf' })
  // The canvas is hidden only while its page is being drawn, so one that shows may still be empty.
  await expect.poll(renderModes).toEqual([true])
  await expect(remove.locator('..').locator('.react-pdf__Page canvas')).toBeVisible()
  await expect.poll(() => pdfRenderers(page).length).toBe(1)
  expect(pdfjsFiles).toContainEqual({
    path: '/pdfjs/standard_fonts/FoxitSymbol.pfb',
    status: 200,
    type: expect.not.stringContaining('html'),
  })

  await remove.click()
  await expect.poll(() => pdfRenderers(page).length).toBe(0)
  expect(rendererWarnings).toEqual([])
  expect(errors).toEqual([])
})

test('turning a PDF into images for the model draws its pages in a renderer that stops once they are read', async ({
  page,
}) => {
  const errors = collectPageErrors(page)
  const rendererWarnings = collectRendererWarnings(page)
  const renderersStarted: string[] = []
  page.on('worker', (worker) => {
    if (worker.url().includes('pdf.renderer')) {
      renderersStarted.push(worker.url())
    }
  })
  await loginViaEmailCode(page)
  await page.goto('/chats/new')
  const pdf = await PDFDocument.create()
  pdf.addPage([500, 650]).drawRectangle({ x: 0, y: 0, width: 500, height: 650, color: rgb(0, 0, 0) })
  const pdfBytes = [...(await pdf.save())]
  const renderModes = await recordRenderModes(page)

  const centrePixel = await page.evaluate(async (bytes) => {
    const modulePath = '/src/files/transformers/pdf-to-images.ts'
    const { pdfToImages } = (await import(
      /* @vite-ignore */ modulePath
    )) as typeof import('../src/files/transformers/pdf-to-images')
    const blob = new Blob([new Uint8Array(bytes)], { type: 'application/pdf' })
    const file = { id: 'black.pdf', filename: 'black.pdf', mimeType: blob.type, size: blob.size, createdAt: 0, blob }
    const { images } = await pdfToImages(file)
    const image = new Image()
    image.src = images[0].dataUrl
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')
    if (!context) {
      throw new Error('No 2D context to read the image back')
    }
    context.drawImage(image, 0, 0)
    return [...context.getImageData(image.width / 2, image.height / 2, 1, 1).data]
  }, pdfBytes)

  // Black and opaque: the page was drawn, not left transparent.
  expect(centrePixel).toEqual([0, 0, 0, 255])
  expect(await renderModes()).toEqual([true])
  expect(renderersStarted).toHaveLength(1)
  await expect.poll(() => pdfRenderers(page).length).toBe(0)
  expect(rendererWarnings).toEqual([])
  expect(errors).toEqual([])
})
