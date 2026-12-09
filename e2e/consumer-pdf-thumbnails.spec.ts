/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { importBackup } from './import-backup'
import { PDFDocument, PDFName, PDFString } from 'pdf-lib'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { collectPageErrors, loginViaEmailCode, openSidebarOnMobile } from './helpers'
import { contentView, sendAttachment } from './office-preview'
import { expect, test } from './test'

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
  await expect(card.locator('.react-pdf__Page canvas')).toBeVisible()
  const after = (await card.boundingBox())!
  // Firefox reports sub-pixel noise (175.99998 vs 176) after scrolling; a real layout shift is far larger.
  expect(after.width).toBeCloseTo(before.width, 1)
  expect(after.height).toBeCloseTo(before.height, 1)
  await expect(page.getByTitle('history-40.pdf', { exact: true }).locator('.react-pdf__Document')).toHaveCount(0)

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
  await expect(tallPageCanvas).toBeVisible()
  const canvasPixels = await tallPageCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.width * canvas.height)
  expect(canvasPixels).toBeGreaterThan(0)
  expect(canvasPixels).toBeLessThanOrEqual(2 ** 26 / 50)
  await preview.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(preview).toBeHidden()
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
  await expect(secondPage.locator('canvas')).toBeVisible()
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
  await expect(onlineCard.locator('.react-pdf__Page canvas')).toBeVisible()
  await expect(page.locator('textarea')).toBeVisible()
})
