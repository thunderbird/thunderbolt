/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { importBackup } from './import-backup'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { collectPageErrors, loginViaEmailCode, openSidebarOnMobile } from './helpers'
import { expect, test } from './test'

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGNgYPhPIhrVMKph2GoAAJLb/wFh5Z4RAAAAAElFTkSuQmCC',
  'base64',
)

test('a sent image opens in the side preview', async ({ page }) => {
  const errors = collectPageErrors(page)
  const email = await loginViaEmailCode(page)
  await page.goto('/chats/new')
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: pngBytes })
  await expect(page.getByText('sample.png', { exact: true })).toBeVisible()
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
  await importBackup(page, {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    user: { id: 'image-fixture', email },
    tables: {
      chat_threads: [{ id: chatId, title: 'Image preview' }],
      chat_messages: [
        {
          id: crypto.randomUUID(),
          chatThreadId: chatId,
          parentId: null,
          role: 'user',
          modelId: defaultModelOpus55.id,
          content: 'What is in the image?',
          parts: [
            { type: 'text', text: 'What is in the image?' },
            { type: 'data-attachment', data: { localFileId, filename: 'sample.png', mimeType: 'image/png' } },
          ],
        },
      ],
    },
  })
  await page.goto('/chats/new')
  await openSidebarOnMobile(page)
  await page.getByRole('button', { name: 'Image preview', exact: true }).click()

  await page.getByTitle('sample.png', { exact: true }).click()
  const preview =
    (page.viewportSize()?.width ?? 1280) < 768 ? page.getByRole('dialog') : page.getByTestId('content-view')
  const image = preview.getByRole('img', { name: 'sample.png', exact: true })
  await expect(image).toBeVisible()
  // A decoded image proves the `blob:` URL loads under the app's CSP, which a unit test can't.
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0)
  await expect(preview.getByText(/Preview not available/)).toHaveCount(0)
  await expect(preview.getByRole('button', { name: 'Download', exact: true })).toBeEnabled()
  expect(errors).toEqual([])
})
