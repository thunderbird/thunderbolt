/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { APIRequestContext, Locator } from '@playwright/test'
import { collectPageErrors, createOtpCooldown } from './helpers'
import { expect, test, type Page } from './test'

// The consumer backend in playwright.config.ts; the test plays the CLI against it.
const authUrl = 'http://localhost:8005/v1/api/auth'
const cliClientId = 'thunderbolt-cli'
// Matches testSignInOtp in backend/src/auth/otp-constants.ts (NODE_ENV=test only).
const signInCode = '12345678'
const otpCooldown = createOtpCooldown()

/** Starts a CLI login the way the CLI does and returns its codes. */
const startCliLogin = async (request: APIRequestContext) => {
  const response = await request.post(`${authUrl}/device/code`, { data: { client_id: cliClientId } })
  expect(response.ok()).toBe(true)
  const { device_code: deviceCode, user_code: userCode } = (await response.json()) as {
    device_code: string
    user_code: string
  }
  return { deviceCode, userCode }
}

/** The CLI's next poll. After an approval it returns the CLI's session token. */
const pollCliToken = (request: APIRequestContext, deviceCode: string) =>
  request.post(`${authUrl}/device/token`, {
    data: {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: cliClientId,
    },
  })

/** A brand-new web browser: no server chosen, so the auth gate lets every route through. */
const seedNewBrowser = (page: Page) =>
  // Seeded on the first load only, so a reload keeps the server the sign-in selects.
  page.addInitScript(() => {
    if (!localStorage.getItem('thunderbolt-local-settings')) {
      localStorage.setItem(
        'thunderbolt-local-settings',
        JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
      )
    }
  })

/** Asks for an email code with the sign-in dialog's Continue button, then stamps the backend's resend cooldown. */
const requestCode = async (signIn: Locator, email: string) => {
  await otpCooldown.wait(email)
  const submit = signIn.getByRole('button', { name: 'Continue', exact: true })
  await expect(submit).toBeEnabled()
  const requested = signIn
    .page()
    .waitForResponse((response) => new URL(response.url()).pathname === '/v1/waitlist/join')
  await submit.click()
  expect((await requested).ok()).toBe(true)
  otpCooldown.requested(email)
}

// In local mode the sign-in modal is the server connection flow.
const signInDialog = (page: Page) => page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })

/**
 * Signs in from the "Sign in to continue" shell and waits for the approval. Sign-in opens the
 * encrypted-sync wizard, and the session refresh that follows it mounts the approval. The two race,
 * so refreshes that carry the new token wait until the wizard is up: the approval then stacks on top of it.
 */
const signInFromApprovalPage = async (page: Page, email: string) => {
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const signIn = signInDialog(page)
  await signIn.getByRole('radio', { name: 'Cloud (Waitlist)', exact: true }).check()
  await signIn.getByRole('button', { name: 'Continue', exact: true }).click()
  await signIn.getByPlaceholder('Email', { exact: true }).fill(email)
  await requestCode(signIn, email)

  const wizardShown = Promise.withResolvers<void>()
  await page.route('**/api/auth/get-session*', async (route) => {
    // Only a signed-in refresh carries the bearer token, so earlier session checks pass straight through.
    if (await route.request().headerValue('authorization')) {
      await wizardShown.promise
    }
    await route.continue()
  })
  await page.locator('input[autocomplete="one-time-code"]').fill(signInCode)
  await page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true }).waitFor()
  wizardShown.resolve()
}

const approvalDialog = (page: Page) => page.getByRole('dialog').filter({ hasText: 'Approve CLI sign-in?' })

test('a signed-out browser signs in on the CLI approval page and approves the request', async ({ page, request }) => {
  const pageErrors = collectPageErrors(page)
  await seedNewBrowser(page)
  const { deviceCode, userCode } = await startCliLogin(request)
  const isApprovalUrl = (url: URL) => url.pathname === '/device' && url.searchParams.get('user_code') === userCode

  await page.goto(`/device?user_code=${encodeURIComponent(userCode)}`)
  await expect(page.getByText('Sign in to continue', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(isApprovalUrl)

  await signInFromApprovalPage(page, `cli-device-${crypto.randomUUID()}@thunderbolt.test`)

  const approval = approvalDialog(page)
  await expect(approval.getByText(userCode, { exact: true })).toBeVisible({ timeout: 30_000 })
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Sign-in approved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(isApprovalUrl)
  // The approval consumed the return stash, so going home opens the app instead of replaying it.
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page).toHaveURL(/\/chats\/new$/)

  const tokenResponse = await pollCliToken(request, deviceCode)
  expect(tokenResponse.status()).toBe(200)
  expect(tokenResponse.headers()['set-auth-token']).toBeTruthy()
  expect(pageErrors).toEqual([])
})

test('a browser whose session the server ended signs in again and approves the code it typed', async ({
  page,
  request,
}) => {
  const pageErrors = collectPageErrors(page)
  await seedNewBrowser(page)
  const { deviceCode, userCode } = await startCliLogin(request)
  const email = `cli-device-${crypto.randomUUID()}@thunderbolt.test`

  // The CLI's bare URL, its fallback when the browser can't open the full link.
  await page.goto('/device')
  await signInFromApprovalPage(page, email)
  const codeForm = page.getByRole('dialog').filter({ hasText: 'Sign in to the CLI' })
  await codeForm.getByLabel('Code', { exact: true }).fill(userCode)
  await codeForm.getByRole('button', { name: 'Continue', exact: true }).click()
  // In the URL, the typed code survives the remount that signing in again causes below.
  await expect(page).toHaveURL((url) => url.pathname === '/device' && url.searchParams.get('user_code') === userCode)
  const approval = approvalDialog(page)
  await expect(approval.getByText(userCode, { exact: true })).toBeVisible({ timeout: 30_000 })

  // Ends the session on the server only. The page keeps its token and its cached session.
  const signedOut = await page.evaluate(async (url) => {
    const { token } = JSON.parse(localStorage.getItem('thunderbolt_auth_token')!) as { token: string }
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    return response.ok
  }, `${authUrl}/sign-out`)
  expect(signedOut).toBe(true)

  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  // Already on the cloud's email step: the first sign-in picked the server.
  const signIn = signInDialog(page)
  await expect(signIn).toBeVisible()
  // By text: the role locator skips a dialog the sign-in modal marks aria-hidden, even while it covers the modal.
  await expect(page.getByText('Approve CLI sign-in?', { exact: true })).toBeHidden()
  await expect(page.getByText("Code didn't work", { exact: true })).toBeHidden()

  await signIn.getByPlaceholder('Email', { exact: true }).fill(email)
  await requestCode(signIn, email)
  await page.locator('input[autocomplete="one-time-code"]').fill(signInCode)

  await expect(approval.getByText(userCode, { exact: true })).toBeVisible({ timeout: 30_000 })
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Sign-in approved', { exact: true })).toBeVisible()

  const tokenResponse = await pollCliToken(request, deviceCode)
  expect(tokenResponse.status()).toBe(200)
  expect(pageErrors).toEqual([])
})
