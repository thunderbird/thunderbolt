/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { buildArchive, readExportArchive } from './export-archive'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, loginViaEmailCode, openSidebarOnMobile } from './helpers'
import { closeImportResult, importResult, resultCount, type ImportFile } from './import-backup'
import { expect, isolateProviderRequests, resetOriginStorage, test, type Page } from './test'

const uniqueName = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`

/** Picks a file in Settings → Preferences → Data → Import Data. */
const pickImportFile = async (page: Page, file: ImportFile) => {
  await page.goto('/settings/preferences')
  await page.getByTestId('import-data-file').setInputFiles(file)
}

/** Opens Settings → Preferences → Data's export options, optionally unchecks attachments, and starts the export. */
const startSettingsExport = async (page: Page, options: { withoutAttachments?: boolean } = {}) => {
  await page.getByRole('button', { name: 'Export Your Data' }).click()
  const optionsDialog = page.getByRole('alertdialog', { name: 'Export your data' })
  if (options.withoutAttachments) {
    await optionsDialog.getByRole('switch', { name: 'Include attachments' }).click()
  }
  await optionsDialog.getByRole('button', { name: 'Export', exact: true }).click()
}

const zipFile = (buffer: Buffer): ImportFile => ({ name: 'backup.zip', mimeType: 'application/zip', buffer })

test('a full backup carries its attachments into another browser', async ({
  page,
  browser,
  browserName,
  playwright,
  baseURL,
}, testInfo) => {
  const errors = collectPageErrors(page)
  const title = uniqueName('Backup')
  const marker = uniqueName('Attached')
  await loginViaEmailCode(page)
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
  await page.locator('textarea').fill(title)
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(marker) })
  // Send as soon as the button allows it. The archive below must include the file.
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
  await expect(page.getByRole('button', { name: 'Stop generating', exact: true })).toHaveCount(0)

  await openSidebarOnMobile(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Preferences', exact: true }).click()
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), startSettingsExport(page)])
  expect(download.suggestedFilename()).toMatch(/^thunderbolt-export-\d{4}-\d{2}-\d{2}\.zip$/)
  const exported = page.getByRole('alertdialog', { name: 'Export saved' })
  await expect(resultCount(page, 'File')).toHaveText(download.suggestedFilename())
  await exported.getByRole('button', { name: 'Done', exact: true }).click()
  const path = await download.path()
  const archive = await readExportArchive(path)
  expect(archive.manifest.schemaVersion).toBe(2)
  expect(archive.manifest.kind).toBeUndefined()
  expect(archive.tables.chat_threads?.map((thread) => thread.title)).toContain(title)
  const exportedThreadId = archive.tables.chat_threads?.find((thread) => thread.title === title)?.id
  expect(exportedThreadId).toBeTruthy()
  expect([...archive.files.values()].map(({ bytes }) => bytes.toString('utf8'))).toEqual([marker])

  // The same data without attachments holds no file entries, and says so in its manifest.
  const [withoutFiles] = await Promise.all([
    page.waitForEvent('download', { timeout: 60_000 }),
    startSettingsExport(page, { withoutAttachments: true }),
  ])
  await page
    .getByRole('alertdialog', { name: 'Export saved' })
    .getByRole('button', { name: 'Done', exact: true })
    .click()
  const archiveWithoutFiles = await readExportArchive(await withoutFiles.path())
  expect(archiveWithoutFiles.manifest.attachments).toBe('excluded')
  expect(archiveWithoutFiles.files.size).toBe(0)
  expect(archiveWithoutFiles.tables.chat_threads?.map((thread) => thread.title)).toContain(title)

  if (!baseURL) {
    throw new Error('The consumer project needs a baseURL')
  }
  // WebKit's ephemeral contexts reject OPFS, so the second browser needs a persistent profile to keep what it
  // imports across the reload below, as a Safari user's does. Its storage reset wipes the OPFS every WebKit
  // profile shares, so close this page first: its database and workers shut down before the wipe.
  if (browserName === 'webkit') {
    await page.close()
  }
  const profile = await mkdtemp(join(tmpdir(), 'thunderbolt-backup-'))
  try {
    const otherBrowser =
      browserName === 'webkit'
        ? await playwright.webkit.launchPersistentContext(profile, { baseURL })
        : await browser.newContext({ baseURL })
    try {
      await isolateProviderRequests(otherBrowser, testInfo.project.name)
      const pageB = await otherBrowser.newPage()
      if (browserName === 'webkit') {
        await resetOriginStorage(pageB, baseURL)
      }
      const errorsB = collectPageErrors(pageB)
      await loginViaEmailCode(pageB)

      await pickImportFile(pageB, zipFile(await readFile(path)))
      const dialog = pageB.getByRole('alertdialog', { name: 'Import this backup?' })
      await expect(dialog.getByText(/It also holds 1 attachment/)).toBeVisible()
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      await expect(importResult(pageB)).toHaveText('Backup imported', { timeout: 60_000 })
      await expect(resultCount(pageB, 'Files restored')).toHaveText('1')
      await closeImportResult(pageB)

      await pageB.goto('/')
      await openSidebarOnMobile(pageB)
      await pageB.getByRole('button', { name: title, exact: true }).click()
      // Another account's chat gets an id of its own, so it can sync.
      await expect(pageB).toHaveURL(/\/chats\/(?!new$)[^/]+$/)
      expect(new URL(pageB.url()).pathname).not.toContain(String(exportedThreadId))
      // The attachment's text preview reads the restored bytes.
      await expect(pageB.locator('[data-message-id]').getByText(marker)).toBeVisible()
      expect(errorsB).toEqual([])
    } finally {
      await otherBrowser.close()
    }
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
  expect(errors).toEqual([])
})

test('an archive cut short says it is incomplete', async ({ page }) => {
  const errors = collectPageErrors(page)
  await loginViaEmailCode(page)
  const truncated = await buildArchive({ tables: { tasks: [{ id: crypto.randomUUID(), item: 'x' }] }, truncateBy: 40 })

  await pickImportFile(page, zipFile(truncated))

  await expect(page.locator('#import-data-error')).toHaveText(
    'This file is incomplete. It may not have finished saving or downloading.',
  )
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('an archive missing an attachment says so before and after the import', async ({ page }) => {
  await expectMissingAttachmentNotes(page, {
    confirm: "1 attachment it refers to is not in the file, so it won't open.",
    result: "1 file wasn't in the backup, so it won't open.",
  })
})

test('a backup made without attachments says so instead of naming missing files', async ({ page }) => {
  await expectMissingAttachmentNotes(page, {
    manifest: { attachments: 'excluded' },
    confirm: 'This backup was made without attachments.',
    result: 'This backup was made without attachments.',
  })
})

type MissingAttachmentNotes = { manifest?: Record<string, unknown>; confirm: string; result: string }

/** Imports an archive whose one attachment is absent, and checks what the confirm step and the result say. */
const expectMissingAttachmentNotes = async (page: Page, notes: MissingAttachmentNotes) => {
  const errors = collectPageErrors(page)
  await loginViaEmailCode(page)
  const title = uniqueName('Missing')
  const fileId = crypto.randomUUID()
  const threadId = crypto.randomUUID()
  const archive = await buildArchive({
    manifest: notes.manifest,
    tables: {
      chat_threads: [{ id: threadId, title }],
      chat_messages: [
        {
          id: crypto.randomUUID(),
          chatThreadId: threadId,
          role: 'user',
          parts: [
            { type: 'text', text: title },
            {
              type: 'data-attachment',
              data: { localFileId: fileId, filename: 'gone.txt', mimeType: 'text/plain', size: 4 },
            },
          ],
        },
      ],
    },
    files: [{ id: fileId, filename: 'gone.txt', mimeType: 'text/plain', text: 'gone' }],
    dropFiles: [fileId],
  })

  await pickImportFile(page, zipFile(archive))
  const dialog = page.getByRole('alertdialog', { name: 'Import this backup?' })
  await expect(dialog.getByText(notes.confirm)).toBeVisible()
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()

  await expect(importResult(page)).toHaveText('Backup imported', { timeout: 60_000 })
  await expect(page.getByRole('alertdialog')).toContainText(notes.result)
  await closeImportResult(page)
  expect(errors).toEqual([])
}
