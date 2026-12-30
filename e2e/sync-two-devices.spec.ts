/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Page } from '@playwright/test'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { completeFirstDeviceSetup, finishAdditionalDeviceSetup, startAdditionalDeviceSetup } from './e2ee/helpers'
import { fakeProviderReply } from './fake-provider'
import { importBackup } from './import-backup'
import { collectPageErrors, loginViaEmailCode, openSidebarOnMobile, sendChatPrompt } from './helpers'
import { expect, isolateProviderRequests, test } from './test'

test.slow()
test.skip(process.env.E2E_EXTENDED_WEBKIT_PERSISTENT === 'true', 'PowerSync runs only in the Linux extended suite')

/** Enrol a second device the way a user without the first device at hand does: with the recovery phrase. */
const enrollWithRecoveryPhrase = async (page: Page, recoveryPhrase: string) => {
  const dialog = await startAdditionalDeviceSetup(page)
  await dialog.getByRole('button', { name: 'Use my recovery key' }).click()
  await dialog.getByPlaceholder('word1 word2 word3 ...').fill(recoveryPhrase)
  await dialog.getByRole('button', { name: 'Submit' }).click()
  await finishAdditionalDeviceSetup(page)
}

test('chats and model reasoning preferences sync between devices without reloading', async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const errors = collectPageErrors(page)
  if (!baseURL) {
    throw new Error('Extended sync project needs a baseURL')
  }
  page.on('requestfailed', (request) => {
    if (new URL(request.url()).pathname === '/v1/waitlist/join') {
      console.warn(`Consumer sign-in request failed: ${request.url()}: ${request.failure()?.errorText}`)
    }
  })
  const email = await loginViaEmailCode(page)
  const recoveryPhrase = await completeFirstDeviceSetup(page)
  // A session is bound to the device that set up encryption, so the second device needs its own sign-in.
  const otherDevice = await browser.newContext({ baseURL })
  try {
    await isolateProviderRequests(otherDevice, testInfo.project.name)
    const secondPage = await otherDevice.newPage()
    const secondErrors = collectPageErrors(secondPage)
    await loginViaEmailCode(secondPage, email)
    await enrollWithRecoveryPhrase(secondPage, recoveryPhrase)
    await page.goto('/')
    await secondPage.goto('/')

    for (const devicePage of [page, secondPage]) {
      await devicePage.getByTestId('model-selector-trigger').click()
      await devicePage.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
      await devicePage.keyboard.press('Escape')
    }

    const firstSelector = page.getByTestId('model-selector-trigger')
    const secondSelector = secondPage.getByTestId('model-selector-trigger')
    await expect(firstSelector).toHaveAttribute('title', 'Reasoning effort: Medium')
    await firstSelector.click()
    const firstEffort = page.getByRole('slider', { name: 'Reasoning effort' })
    // The label can show the default while the slider is still loading the saved preference.
    await expect(firstEffort).toBeEnabled()
    await firstEffort.press('ArrowRight')
    await expect(firstSelector).toHaveAttribute('title', 'Reasoning effort: High')
    await expect(firstEffort).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(secondSelector).toHaveAttribute('title', 'Reasoning effort: High', { timeout: 60_000 })

    // The second device changes the same model in its own, unrelated chat.
    await secondSelector.click()
    const secondEffort = secondPage.getByRole('slider', { name: 'Reasoning effort' })
    await expect(secondEffort).toBeEnabled()
    await secondEffort.press('ArrowLeft')
    await expect(secondSelector).toHaveAttribute('title', 'Reasoning effort: Medium')
    await expect(secondEffort).toBeEnabled()
    await secondPage.keyboard.press('Escape')
    await expect(firstSelector).toHaveAttribute('title', 'Reasoning effort: Medium', { timeout: 60_000 })

    const title = `Sync check ${crypto.randomUUID().slice(0, 8)}`
    await sendChatPrompt(page, title)
    // The app saves the new chat before it asks the provider to reply.
    await openSidebarOnMobile(secondPage)
    await expect(secondPage.getByText(title, { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText(fakeProviderReply)).toBeVisible()

    // A chat file from another account reuses this chat's id. The import keeps it apart under ids of its own, and
    // those reach the other device; the original ids would have overwritten this chat instead.
    await expect(page).toHaveURL(/\/chats\/(?!new$)[^/]+$/)
    const chatId = new URL(page.url()).pathname.split('/').pop()
    const importedTitle = `Imported chat ${crypto.randomUUID().slice(0, 8)}`
    await importBackup(page, {
      format: 'thunderbolt-export',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      user: { id: 'another-account', email: 'another-account@example.com' },
      tables: {
        chat_threads: [{ id: chatId, title: importedTitle, deletedAt: null }],
        chat_messages: [
          {
            id: crypto.randomUUID(),
            chatThreadId: chatId,
            parentId: null,
            role: 'user',
            content: importedTitle,
            parts: [{ type: 'text', text: importedTitle }],
            deletedAt: null,
          },
        ],
      },
    })
    await expect(secondPage.getByText(importedTitle, { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(secondPage.getByText(title, { exact: true })).toBeVisible()
    // The messages follow the thread under their new ids.
    await secondPage.getByRole('button', { name: importedTitle, exact: true }).click()
    await expect(secondPage.locator('[data-message-id]').getByText(importedTitle, { exact: true })).toBeVisible({
      timeout: 60_000,
    })

    // A full backup from another account reuses a thread id this account already owns on the server. Without a
    // re-key the import would overwrite that thread, and the other device would show the imported title in its place.
    await page.goto('/chats/new')
    const secondTitle = `Second chat ${crypto.randomUUID().slice(0, 8)}`
    await sendChatPrompt(page, secondTitle)
    await expect(secondPage.getByText(secondTitle, { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText(fakeProviderReply)).toBeVisible()
    await expect(page).toHaveURL(/\/chats\/(?!new$)[^/]+$/)
    const secondChatId = new URL(page.url()).pathname.split('/').pop()

    const projectName = `Backup project ${crypto.randomUUID().slice(0, 8)}`
    const backupTitle = `Backup chat ${crypto.randomUUID().slice(0, 8)}`
    const projectId = crypto.randomUUID()
    await importBackup(page, {
      format: 'thunderbolt-export',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      user: { id: 'another-account', email: 'another-account@example.com' },
      tables: {
        projects: [{ id: projectId, name: projectName, deletedAt: null }],
        chat_threads: [{ id: secondChatId, title: backupTitle, projectId, deletedAt: null }],
        chat_messages: [
          {
            id: crypto.randomUUID(),
            chatThreadId: secondChatId,
            parentId: null,
            role: 'user',
            content: backupTitle,
            parts: [{ type: 'text', text: backupTitle }],
            deletedAt: null,
          },
        ],
      },
    })
    await secondPage.getByRole('button', { name: projectName, exact: true }).click()
    await expect(secondPage.locator('[id^="project-chats-"]').getByText(backupTitle, { exact: true })).toBeVisible({
      timeout: 60_000,
    })
    await expect(secondPage.getByText(secondTitle, { exact: true })).toBeVisible()
    expect(errors).toEqual([])
    expect(secondErrors).toEqual([])
  } finally {
    await otherDevice.close()
  }
})
