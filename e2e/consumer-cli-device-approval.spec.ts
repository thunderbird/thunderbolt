/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { collectPageErrors } from './helpers'
import { expect, test } from './test'

// The consumer backend in playwright.config.ts; the test plays the CLI against it.
const authUrl = 'http://localhost:8005/v1/api/auth'
const cliClientId = 'thunderbolt-cli'

test('a signed-out browser signs in on the CLI approval page and approves the request', async ({ page, request }) => {
  const pageErrors = collectPageErrors(page)
  // A brand-new web browser: no server chosen, so the auth gate lets every route through.
  // Seeded on the first load only, so a reload keeps the server the sign-in selects.
  await page.addInitScript(() => {
    if (!localStorage.getItem('thunderbolt-local-settings')) {
      localStorage.setItem(
        'thunderbolt-local-settings',
        JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
      )
    }
  })

  const codeResponse = await request.post(`${authUrl}/device/code`, { data: { client_id: cliClientId } })
  expect(codeResponse.ok()).toBe(true)
  const { device_code: deviceCode, user_code: userCode } = (await codeResponse.json()) as {
    device_code: string
    user_code: string
  }
  const isApprovalUrl = (url: URL) => url.pathname === '/device' && url.searchParams.get('user_code') === userCode

  await page.goto(`/device?user_code=${encodeURIComponent(userCode)}`)
  await expect(page.getByText('Sign in to continue', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(isApprovalUrl)

  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('radio', { name: 'Cloud (Waitlist)', exact: true }).check()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByPlaceholder('Email', { exact: true }).fill(`cli-device-${crypto.randomUUID()}@thunderbolt.test`)
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  // Sign-in opens the encrypted-sync wizard, and the session refresh that follows it mounts the
  // approval. The two race, so hold that refresh until the wizard is up: the approval then stacks
  // on top of it. The flag flips before the browser sees a successful sign-in response.
  let signedIn = false
  await page.route('**/api/auth/sign-in/email-otp', async (route) => {
    const response = await route.fetch()
    signedIn = response.ok()
    await route.fulfill({ response })
  })
  const wizardShown = page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true }).waitFor()
  await page.route('**/api/auth/get-session*', async (route) => {
    if (signedIn) {
      await wizardShown
    }
    await route.continue()
  })
  await page.locator('input[autocomplete="one-time-code"]').fill('12345678')

  const approval = page.getByRole('dialog').filter({ hasText: 'Approve CLI sign-in?' })
  await expect(approval.getByText(userCode, { exact: true })).toBeVisible({ timeout: 30_000 })
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Sign-in approved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(isApprovalUrl)
  // The approval consumed the return stash, so going home opens the app instead of replaying it.
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page).toHaveURL(/\/chats\/new$/)

  const tokenResponse = await request.post(`${authUrl}/device/token`, {
    data: {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: cliClientId,
    },
  })
  expect(tokenResponse.status()).toBe(200)
  expect(tokenResponse.headers()['set-auth-token']).toBeTruthy()
  expect(pageErrors).toEqual([])
})
