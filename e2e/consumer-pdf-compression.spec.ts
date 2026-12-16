/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { PDFDocument, PDFString } from 'pdf-lib'
import { collectPageErrors, loginViaEmailCode } from './helpers'
import { expect, test } from './test'

const mebibyte = 1024 * 1024

test('a PDF over the 25 MB attachment limit that compresses under it is accepted', async ({ page }) => {
  test.setTimeout(120_000)
  const errors = collectPageErrors(page)
  await loginViaEmailCode(page)
  // Many uncompressed objects of repeated text: re-saving them into compressed object streams shrinks the file a lot.
  const pdf = await PDFDocument.create()
  pdf.addPage([500, 650]).drawText('Compressible PDF', { x: 30, y: 580, size: 18 })
  const filler = PDFString.of('Repeated filler text. '.repeat(20))
  Array.from({ length: 55_000 }, (_, index) => pdf.context.register(pdf.context.obj({ Index: index, Filler: filler })))
  const bytes = await pdf.save({ useObjectStreams: false, objectsPerTick: Infinity })
  // Over the composer's 25 MiB limit, and under the 32 MiB the app still tries to compress.
  expect(bytes.length).toBeGreaterThan(25 * mebibyte)
  expect(bytes.length).toBeLessThan(32 * mebibyte)

  await page.goto('/chats/new')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'large.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(bytes),
  })

  const card = page.getByRole('button', { name: 'Remove large.pdf' })
  const refusal = page.getByText('"large.pdf" is too large (max 25MB).')
  // Compression can take a while; wait for whichever outcome comes first.
  await expect(card.or(refusal)).toBeVisible({ timeout: 30_000 })
  await expect(refusal).toHaveCount(0)
  await expect(card).toBeVisible()
  // Each storage slot keeps its attachments in a database of its own, so look in every one of them.
  const stored = await page.evaluate(async (filename) => {
    const names = (await indexedDB.databases()).flatMap(({ name }) =>
      name?.startsWith('thunderbolt-files') ? [name] : [],
    )
    const records = await Promise.all(
      names.map(
        (name) =>
          new Promise<{ filename: string; size: number; bytes: ArrayBuffer }[]>((resolve, reject) => {
            const request = indexedDB.open(name)
            request.onerror = () => reject(request.error)
            request.onsuccess = () => {
              const database = request.result
              try {
                const read = database.transaction('attachments').objectStore('attachments').getAll()
                read.onsuccess = () => {
                  database.close()
                  resolve(read.result)
                }
                read.onerror = () => {
                  database.close()
                  reject(read.error)
                }
              } catch (error) {
                database.close()
                reject(error)
              }
            }
          }),
      ),
    )
    return records
      .flat()
      .filter((record) => record.filename === filename)
      .map(({ size, bytes }) => ({ size, byteLength: bytes.byteLength }))
  }, 'large.pdf')
  expect(stored).toHaveLength(1)
  expect(stored[0].size).toBe(stored[0].byteLength)
  expect(stored[0].size).toBeLessThan(25 * mebibyte)
  expect(errors).toEqual([])
})
