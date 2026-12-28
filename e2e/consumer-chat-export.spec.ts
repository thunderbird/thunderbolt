/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFile } from 'node:fs/promises'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { readExportArchive } from './export-archive'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, loginViaEmailCode, openSidebarOnMobile, sendChatPrompt } from './helpers'
import { closeImportResult, importResult, resultCount, type ImportFile } from './import-backup'
import { expect, isolateProviderRequests, test, type Page } from './test'

const isMobile = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768

/** Opens the chat's menu (right-click on desktop, the action sheet on mobile) and picks an action. */
const chooseChatAction = async (page: Page, title: string, action: string) => {
  await openSidebarOnMobile(page)
  await page.getByRole('button', { name: title, exact: true }).click({ button: 'right' })
  await page.getByRole(isMobile(page) ? 'button' : 'menuitem', { name: action, exact: true }).click()
}

/** Starts a chat's export from its menu and confirms the options step, keeping attachments. */
const exportChatFromMenu = async (page: Page, title: string) => {
  await chooseChatAction(page, title, 'Export')
  await page
    .getByRole('alertdialog', { name: 'Export this chat' })
    .getByRole('button', { name: 'Export', exact: true })
    .click()
}

/**
 * Opens the given sidebar section and leaves the page as it is. Navigation stays in-app: a private WebKit context
 * has no OPFS, so its database lives in memory, and a page load empties it unless sync has restored it.
 */
const openSidebarSection = async (page: Page, section: 'Chats' | 'Settings') => {
  await openSidebarOnMobile(page)
  await page.getByRole('navigation', { name: 'Sidebar sections' }).getByRole('button', { name: section }).click()
}

/** Picks the file in Settings → Preferences → Data → Import Data and confirms the single-chat dialog. */
const importChatFile = async (page: Page, file: ImportFile, fromEmail: string) => {
  await openSidebarSection(page, 'Settings')
  await page.getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('import-data-file').setInputFiles(file)
  const dialog = page.getByRole('alertdialog', { name: 'Import this chat?' })
  await expect(
    dialog.getByText(`This chat was exported by a different account (${fromEmail}).`, { exact: true }),
  ).toBeVisible()
  await expect(dialog.getByText(/Importing it adds a copy of this chat\./)).toBeVisible()
  await expect(dialog.getByText(/it's updated/)).toHaveCount(0)
  // A ZIP chat is written in batches, so it can stop partway; a JSON chat is one transaction.
  await expect(dialog.getByText(/Import the same file again to finish\./)).toHaveCount(
    file.name.endsWith('.zip') ? 1 : 0,
  )
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importResult(page)).toBeVisible({ timeout: 60_000 })
}

test('a chat exported from its menu imports into another account as a copy, once', async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const errors = collectPageErrors(page)
  const title = `Exportable${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  const marker = `Attached${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  const emailA = await loginViaEmailCode(page)
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(marker),
  })
  await expect(page.getByText('notes.txt', { exact: true })).toBeVisible()
  await sendChatPrompt(page, title)
  await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
  await expect(page.getByRole('button', { name: 'Stop generating', exact: true })).toHaveCount(0)

  const [saved] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    exportChatFromMenu(page, title),
  ])
  expect(saved.suggestedFilename()).toMatch(new RegExp(`^thunderbolt-chat-${title}-\\d{4}-\\d{2}-\\d{2}\\.zip$`))
  const savedPath = await saved.path()
  const file = await readExportArchive(savedPath)
  expect(file.manifest.kind).toBe('chat')
  expect(file.manifest.user.email).toBe(emailA)
  expect(file.raw).not.toContain('"userId"')
  expect(Object.keys(file.tables).sort()).toEqual(['chat_messages', 'chat_threads'])
  expect(file.tables.chat_threads).toHaveLength(1)
  expect(file.tables.chat_threads[0].title).toBe(title)
  expect(file.tables.chat_messages.length).toBeGreaterThanOrEqual(2)
  expect([...file.files.values()].map(({ bytes }) => bytes.toString('utf8'))).toEqual([marker])
  const archive = { name: 'chat.zip', mimeType: 'application/zip', buffer: await readFile(savedPath) }

  if (!baseURL) {
    throw new Error('The consumer project needs a baseURL')
  }
  const otherAccount = await browser.newContext({ baseURL })
  try {
    await isolateProviderRequests(otherAccount, testInfo.project.name)
    const pageB = await otherAccount.newPage()
    const errorsB = collectPageErrors(pageB)
    await loginViaEmailCode(pageB)

    await importChatFile(pageB, archive, emailA)
    await expect(importResult(pageB)).toHaveText(`Imported a copy of the chat “${title}”.`)
    await expect(resultCount(pageB, 'Files restored')).toHaveText('1')
    await expect(resultCount(pageB, 'Messages')).toHaveText(String(file.tables.chat_messages.length))
    await closeImportResult(pageB)
    await openSidebarSection(pageB, 'Chats')
    await pageB.getByRole('button', { name: title, exact: true }).click()
    await expect(pageB.locator('[data-message-id]').getByText(title, { exact: true })).toBeVisible()
    await expect(pageB.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
    // The attachment's text preview reads the restored bytes under the copy's file id.
    await expect(pageB.locator('[data-message-id]').getByText(marker)).toBeVisible()
    // The copy has ids of its own, so the other account's chat is never overwritten.
    expect(pageB.url()).not.toContain(String(file.tables.chat_threads[0].id))

    // Importing the same file again updates the copy in place, so its rows count again and no second chat appears,
    // and its attachment is already on this device, so none is restored or reported missing.
    await importChatFile(pageB, archive, emailA)
    await expect(importResult(pageB)).toHaveText(`Imported a copy of the chat “${title}”.`)
    await expect(resultCount(pageB, 'Messages')).toHaveText(String(file.tables.chat_messages.length))
    await expect(resultCount(pageB, 'Files restored')).toHaveText('0')
    await expect(pageB.getByRole('alertdialog').getByText(/in the backup/)).toHaveCount(0)
    await closeImportResult(pageB)
    await openSidebarSection(pageB, 'Chats')
    await expect(pageB.getByRole('button', { name: title, exact: true })).toHaveCount(1)
    expect(errorsB).toEqual([])
  } finally {
    await otherAccount.close()
  }
  expect(errors).toEqual([])
})

test('a chat file in the older JSON format still imports as a copy', async ({ page }) => {
  const errors = collectPageErrors(page)
  const title = `Legacy${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  await loginViaEmailCode(page)
  const legacy = {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    kind: 'chat',
    user: { id: 'someone-else', email: 'someone-else@example.com' },
    tables: {
      chat_threads: [{ id: crypto.randomUUID(), title }],
      chat_messages: [] as unknown[],
    },
  }

  await importChatFile(
    page,
    { name: 'chat.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(legacy)) },
    'someone-else@example.com',
  )
  await expect(importResult(page)).toHaveText(`Imported a copy of the chat “${title}”.`)
  await closeImportResult(page)
  await openSidebarSection(page, 'Chats')
  await expect(page.getByRole('button', { name: title, exact: true })).toHaveCount(1)
  expect(errors).toEqual([])
})
