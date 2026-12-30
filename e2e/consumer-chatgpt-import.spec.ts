/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import JSZip from 'jszip'
import { closeImportResult, importResult, resultCount } from './import-backup'
import { expect, test } from './test'
import { loginViaEmailCode, openSidebarOnMobile } from './helpers'

const conversation = (id: string, title: string) => ({
  id,
  title,
  create_time: 1700000000,
  current_node: 'answer',
  mapping: {
    question: {
      parent: null,
      message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Import test question'] } },
    },
    answer: {
      parent: 'question',
      message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Import test answer'] } },
    },
  },
})

const jsonFile = (name: string, payload: unknown) => ({
  name,
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify(payload)),
})

test('previews, cancels, reselects and imports split ChatGPT files', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const input = page.getByTestId('import-data-file')
  const files = [
    jsonFile('conversations-001.json', [conversation('one', 'ChatGPT imported one')]),
    jsonFile('conversations-002.json', [conversation('two', 'ChatGPT imported two')]),
  ]
  await input.setInputFiles(files)
  const dialog = page.getByRole('alertdialog', { name: 'Import 2 conversations from ChatGPT?' })
  await expect(resultCount(page, 'Chats')).toHaveText('2')
  await expect(resultCount(page, 'Messages')).toHaveText('4')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).not.toBeVisible()
  await expect(importResult(page)).not.toBeVisible()
  await input.setInputFiles(files)
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importResult(page)).toHaveText('Conversations imported')
  await expect(resultCount(page, 'Chats')).toHaveText('2')
  await expect(resultCount(page, 'Messages')).toHaveText('4')
  await closeImportResult(page)
  await page.goto('/')
  await openSidebarOnMobile(page)
  await page.getByText('ChatGPT imported one', { exact: true }).click()
  await expect(page.getByText('Import test question', { exact: true })).toBeVisible()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
})

test('rejects malformed exports and still accepts native backups', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const input = page.getByTestId('import-data-file')
  await input.setInputFiles(jsonFile('conversations.json', [conversation('one', 'Valid'), { title: 'Invalid' }]))
  await expect(page.locator('#import-data-error')).toContainText('missing its message mapping')
  await expect(page.getByRole('alertdialog')).not.toBeVisible()
  await input.setInputFiles(
    jsonFile('backup.json', {
      format: 'thunderbolt-export',
      schemaVersion: 1,
      tables: {
        chat_threads: [
          { id: 'native-import-test', title: 'Native backup' },
          { id: 'native-import-test-two', title: 'Native backup two' },
        ],
      },
    }),
  )
  const dialog = page.getByRole('alertdialog', { name: 'Import this backup?' })
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importResult(page)).toHaveText('Backup imported')
  await expect(resultCount(page, 'Chats')).toHaveText('2')
})

test('imports a ZIP export with split files and ignores other archive contents', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const zip = new JSZip()
  zip.file('export/conversations-1.json', JSON.stringify([conversation('zip-one', 'ZIP imported chat')]))
  zip.file('export/conversations-2.json', JSON.stringify([conversation('zip-two', 'ZIP second chat')]))
  zip.file('user.json', 'not conversation JSON')
  zip.file('chat.html', '<html>ignored</html>')
  zip.file('image.png', new Uint8Array([1, 2, 3]))
  const file = {
    name: 'chatgpt-export.zip',
    mimeType: 'application/zip',
    buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
  }
  await page.getByTestId('import-data-file').setInputFiles(file)
  const dialog = page.getByRole('alertdialog', { name: 'Import 2 conversations from ChatGPT?' })
  await expect(resultCount(page, 'Chats')).toHaveText('2')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  // The dialog still shows an Import button while it closes, and a click on that one confirms nothing.
  await expect(dialog).not.toBeVisible()
  await page.getByTestId('import-data-file').setInputFiles(file)
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importResult(page)).toHaveText('Conversations imported')
  await expect(resultCount(page, 'Messages')).toHaveText('4')
  await closeImportResult(page)
  await page.goto('/')
  await openSidebarOnMobile(page)
  await page.getByText('ZIP imported chat', { exact: true }).click()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
})

test('imports uploaded images and documents, and images ChatGPT generated, from a ZIP export', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const onePixelPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  )
  const withFiles = {
    id: 'media',
    title: 'ChatGPT media chat',
    create_time: 1700000000,
    current_node: 'answer',
    mapping: {
      question: {
        parent: null,
        message: {
          author: { role: 'user' },
          content: {
            content_type: 'multimodal_text',
            parts: [
              { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-Photo1' },
              'Summarize these and draw a cat',
            ],
          },
          metadata: {
            attachments: [
              { id: 'file-Photo1', name: 'photo.png', mime_type: 'image/png' },
              { id: 'file-Report1', name: 'report.pdf', mime_type: 'application/pdf' },
              { id: 'file-Gone1', name: 'missing.pdf', mime_type: 'application/pdf' },
            ],
          },
        },
      },
      drawing: {
        parent: 'question',
        message: {
          author: { role: 'tool', name: 'dalle.text2im' },
          content: {
            content_type: 'multimodal_text',
            parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-Cat1' }],
          },
        },
      },
      answer: {
        parent: 'drawing',
        message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Here is your cat'] } },
      },
    },
  }
  const zip = new JSZip()
  zip.file('conversations.json', JSON.stringify([withFiles]))
  zip.file('file-Photo1-photo.png', onePixelPng)
  zip.file('file-Report1-report.pdf', '%PDF-1.4 test')
  zip.file('dalle-generations/file-Cat1-0d9c2f.png', onePixelPng)
  await page.getByTestId('import-data-file').setInputFiles({
    name: 'chatgpt-export.zip',
    mimeType: 'application/zip',
    buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
  })
  const dialog = page.getByRole('alertdialog', { name: 'Import 1 conversation from ChatGPT?' })
  await expect(resultCount(page, 'Images and documents')).toContainText('3 (')
  await expect(dialog.getByRole('region', { name: 'Not imported' })).toContainText(
    "1 image or file that isn't in the export or can't be stored",
  )
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importResult(page)).toHaveText('Conversations imported')
  await expect(resultCount(page, 'Files imported')).toHaveText('3')
  await closeImportResult(page)
  await page.goto('/')
  await openSidebarOnMobile(page)
  await page.getByText('ChatGPT media chat', { exact: true }).click()
  await expect(page.getByText('Here is your cat', { exact: true })).toBeVisible()
  for (const name of ['photo.png', 'report.pdf', '0d9c2f.png']) {
    await expect(page.getByTitle(name, { exact: true })).toBeVisible()
  }
  await expect(page.getByTitle('missing.pdf', { exact: true })).toHaveCount(0)
})

test('rejects a ZIP without conversation files', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const zip = new JSZip().file('user.json', '{}')
  await page.getByTestId('import-data-file').setInputFiles({
    name: 'other.zip',
    mimeType: 'application/zip',
    buffer: await zip.generateAsync({ type: 'nodebuffer' }),
  })
  await expect(page.locator('#import-data-error')).toContainText('No supported conversations JSON files')
  await expect(page.getByRole('alertdialog')).not.toBeVisible()
})
