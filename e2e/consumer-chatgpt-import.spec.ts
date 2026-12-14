/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import JSZip from 'jszip'
import { closeImportResult, importResult, resultCount } from './import-backup'
import { expect, test } from './test'
import { loginViaEmailCode } from './helpers'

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
  const input = page.getByLabel('Choose import files', { exact: true })
  const files = [
    jsonFile('conversations-001.json', [conversation('one', 'ChatGPT imported one')]),
    jsonFile('conversations-002.json', [conversation('two', 'ChatGPT imported two')]),
  ]
  await input.setInputFiles(files)
  const dialog = page.getByRole('alertdialog', { name: 'Import these conversations?' })
  await expect(dialog).toContainText('2 readable conversations')
  await expect(dialog).toContainText('4 messages will be imported')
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
  await page.getByText('ChatGPT imported one', { exact: true }).click()
  await expect(page.getByText('Import test question', { exact: true })).toBeVisible()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
})

test('rejects malformed exports and still accepts native backups', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const input = page.getByLabel('Choose import files', { exact: true })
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
  const dialog = page.getByRole('alertdialog', { name: 'Import these conversations?' })
  await expect(dialog).toContainText('Import from ChatGPT')
  await expect(dialog).toContainText('2 readable conversations')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByTestId('import-data-file').setInputFiles(file)
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importResult(page)).toHaveText('Conversations imported')
  await expect(resultCount(page, 'Messages')).toHaveText('4')
  await closeImportResult(page)
  await page.goto('/')
  await page.getByText('ZIP imported chat', { exact: true }).click()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Import test answer', { exact: true })).toBeVisible()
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
