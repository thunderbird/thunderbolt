/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { dismissAutomaticSyncSetup, loginViaEmailCode } from './helpers'
import { expect, test } from './test'

test('a session the server ended says so on the empty chat and in the sidebar, across a relaunch', async ({ page }) => {
  // A native install that signed in from local use keeps its local data when the session ends.
  await page.addInitScript(() => {
    if (localStorage.getItem('thunderbolt-local-settings')) {
      return
    }
    localStorage.setItem(
      'thunderbolt-local-settings',
      JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
    )
  })
  await dismissAutomaticSyncSetup(page)
  await page.goto('/chats/new')
  await expect(page.getByRole('heading', { name: 'Connect your AI', exact: true })).toBeVisible({ timeout: 30_000 })

  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const account = page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
  const email = `session-ended-${crypto.randomUUID()}@thunderbolt.test`
  await account.getByRole('textbox', { name: 'Email', exact: true }).fill(email)
  await account.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.locator('input[autocomplete="one-time-code"]').fill('12345678')
  await expect(page.getByRole('button', { name: 'Account menu', exact: true })).toBeVisible({ timeout: 30_000 })

  // Better Auth answers a session it no longer knows with 200 and a null body, not a 401.
  await page.route('**/v1/api/auth/get-session*', (route) =>
    route.fulfill({ contentType: 'application/json', body: 'null' }),
  )
  await page.goto('/chats/new')

  await expect(account).toBeVisible({ timeout: 30_000 })
  // The sign-in dialog opens on top of the note, so it says why too.
  await expect(account.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible()
  await expect(account.getByText(`You were signed in as ${email}.`, { exact: false })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(account).toBeHidden()

  await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible()
  await expect(page.getByText(`You were signed in as ${email}.`, { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Session ended. Sign in again', exact: true })).toBeVisible()

  // No token is left, so nothing on the next launch can rediscover the expiry: the note has to persist.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible({
    timeout: 30_000,
  })

  await page.getByRole('button', { name: 'Sign in again', exact: true }).click()
  await expect(account).toBeVisible()
})

test('on the web, the sign-in page a session the server ended leads to says why', async ({ page }) => {
  const email = await loginViaEmailCode(page, `session-ended-web-${crypto.randomUUID()}@thunderbolt.test`)

  await page.route('**/v1/api/auth/get-session*', (route) =>
    route.fulfill({ contentType: 'application/json', body: 'null' }),
  )
  await page.goto('/chats/new')

  await expect(page).toHaveURL(/\/sign-in/, { timeout: 30_000 })
  // The sign-in dialog opens over the page, and both say why.
  const account = page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
  await expect(account.getByText(`You were signed in as ${email}.`, { exact: false })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(account).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible()
  await expect(page.getByText(`You were signed in as ${email}.`, { exact: false })).toBeVisible()
})

test('a first visit to the sign-in page says nothing about an ended session', async ({ page }) => {
  await page.goto('/sign-in')

  await expect(page.getByRole('heading', { name: 'Continue with email', exact: true })).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.getByText('Your session ended', { exact: true })).toBeHidden()
})
