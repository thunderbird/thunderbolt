/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  collectPageErrors,
  dismissAutomaticSyncSetup,
  expectCenteredAccountDialog,
  loginViaEmailCode,
  openSidebarOnMobile,
} from './helpers'
import { expect, test } from './test'

for (const viewport of [
  { width: 320, height: 480 },
  { width: 390, height: 844 },
  { width: 1280, height: 900 },
]) {
  test.describe(`account entry at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width < 768 })

    for (const option of ['keep', 'delete'] as const) {
      test(`account-mode sign-out returns to email after choosing ${option}`, async ({ page }, testInfo) => {
        const errors = collectPageErrors(page)
        await loginViaEmailCode(page)
        await openSidebarOnMobile(page)
        await page.getByRole('button', { name: 'Account menu', exact: true }).click()
        await page.getByRole('button', { name: 'Log out', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Log out', exact: true })
        if (option === 'delete') {
          await dialog.getByText('Delete data from device', { exact: true }).click()
        }
        await dialog.getByRole('button', { name: 'Log out', exact: true }).click()
        await expect(page).toHaveURL(/\/sign-in$/)
        await expect(page.getByRole('heading', { name: 'Continue with email', exact: true })).toBeVisible()
        await expect(page.getByText('Waitlist', { exact: true })).toBeInViewport({ ratio: 1 })
        await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeFocused()
        await expect(page.getByRole('button', { name: 'Use my own provider', exact: true })).toHaveCount(0)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width)
        await page.screenshot({ path: testInfo.outputPath('signed-out-entry.png') })
        expect(errors).toEqual([])
      })

      test(`standalone sign-out returns to local use after choosing ${option}`, async ({ page }) => {
        const errors = collectPageErrors(page)
        await page.goto('/sign-in')
        await page.evaluate(() => {
          localStorage.setItem(
            'thunderbolt-local-settings',
            JSON.stringify({
              state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false },
              version: 1,
            }),
          )
        })
        await page.goto('/chats/new')
        await openSidebarOnMobile(page)
        await page.getByRole('button', { name: 'Sign in', exact: true }).click()
        await dismissAutomaticSyncSetup(page)
        const email = `standalone-logout-${crypto.randomUUID()}@thunderbolt.test`
        await page
          .getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
          .getByRole('textbox', { name: 'Email' })
          .fill(email)
        const codeRequested = page.waitForResponse(
          (response) => new URL(response.url()).pathname === '/v1/waitlist/join',
        )
        await page
          .getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
          .getByRole('button', { name: 'Continue', exact: true })
          .click()
        await codeRequested
        await page.locator('input[autocomplete="one-time-code"]').fill('12345678')
        await expect(page.getByRole('button', { name: 'Account menu', exact: true })).toBeVisible()
        await openSidebarOnMobile(page)
        await page.getByRole('button', { name: 'Account menu', exact: true }).click()
        await page.getByRole('button', { name: 'Log out', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Log out', exact: true })
        if (option === 'delete') {
          await dialog.getByText('Delete data from device', { exact: true }).click()
        }
        await dialog.getByRole('button', { name: 'Log out', exact: true }).click()
        await expect(page).toHaveURL(/\/chats\/new$/)
        await expect(page.getByRole('region', { name: 'Connect your AI', exact: true })).toBeVisible()
        const selectedServer = await page.evaluate(
          () => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.cloudUrl,
        )
        if (option === 'delete') {
          expect(selectedServer).toBe('')
        } else {
          expect(selectedServer).toBeTruthy()
        }
        expect(
          await page.evaluate(() => ({
            token: localStorage.getItem('thunderbolt_auth_token'),
            localMode: JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.localMode,
          })),
        ).toEqual({ token: null, localMode: true })
        await openSidebarOnMobile(page)
        await page.getByRole('button', { name: 'Sign in', exact: true }).click()
        await expect(page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })).toBeVisible()
        expect(errors).toEqual([])
      })
    }
  })
}

test('omits the badge when a custom server does not advertise its signup policy', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'thunderbolt-local-settings',
      JSON.stringify({ state: { cloudUrl: '/v1', localMode: false, serverHasAuthenticated: true }, version: 1 }),
    )
  })
  await page.route('**/v1/config', (route) => route.fulfill({ json: { authMode: 'consumer' } }))
  await page.route('**/v1/posthog/config', (route) => route.fulfill({ json: {} }))
  await page.route('**/v1/api/auth/get-session*', (route) =>
    route.fulfill({ contentType: 'application/json', body: 'null' }),
  )
  const config = page.waitForResponse('**/v1/config')
  await page.goto('/sign-in')
  await config
  await expect(page.getByRole('heading', { name: 'Continue with email', exact: true })).toBeVisible()
  await expect(page.getByText('Waitlist', { exact: true })).toHaveCount(0)
})

test('centers the account dialog when resizing across the mobile breakpoint in Preferences', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'thunderbolt-local-settings',
      JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
    )
  })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 675, height: 870 })
  await page.goto('/settings/preferences')
  await page.getByRole('button', { name: 'Sign In', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Connect to Thunderbolt' })
  const field = modal.getByRole('textbox', { name: 'Email', exact: true })
  await expect(field).toBeFocused()
  for (const width of [675, 639, 640, 767, 768, 1024]) {
    await page.setViewportSize({ width, height: 870 })
    await expectCenteredAccountDialog(modal, width)
    if (width === 675) {
      await page.screenshot({ path: testInfo.outputPath('preferences-email.png') })
    }
  }
})

test('the first email submission from a standalone sign-in link survives connecting the server', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'thunderbolt-local-settings',
      JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
    )
  })
  await page.goto('/sign-in')
  await page.getByPlaceholder('Email', { exact: true }).fill('standalone-' + crypto.randomUUID() + '@thunderbolt.test')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
})

test('retries session loading after the server goes offline during standalone sign-in', async ({ page }) => {
  await page.goto('/sign-in')
  await page.evaluate(() => {
    localStorage.setItem(
      'thunderbolt-local-settings',
      JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
    )
  })
  await page.goto('/chats/new')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByPlaceholder('Email', { exact: true }).fill('offline-' + crypto.randomUUID() + '@thunderbolt.test')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  const code = page.locator('input[autocomplete="one-time-code"]')
  await expect(code).toBeVisible()
  const sessionRoute = '**/api/auth/get-session*'
  await page.route(sessionRoute, (route) => route.fulfill({ status: 503, json: { message: 'Offline' } }))
  await code.fill('12345678')
  const setup = page.getByRole('dialog', { name: 'Set up encrypted sync' })
  await expect(setup.getByRole('heading', { name: "Couldn't load your account" })).toBeVisible({ timeout: 20_000 })
  await expect(setup.getByRole('button', { name: 'Close' })).toBeVisible()
  await page.unroute(sessionRoute)
  await setup.getByRole('button', { name: 'Try again' }).click()
  await expect(setup.getByRole('heading', { name: 'Set up sync' })).toBeVisible()
  await setup.getByRole('button', { name: 'Close' }).click()
  await expect(setup).toBeHidden()
})

test('old entry links redirect to the shared email screen', async ({ page }) => {
  for (const route of ['/waitlist', '/signed-out']) {
    await page.goto(route)
    await expect(page).toHaveURL(/\/sign-in$/)
    await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Use my own provider', exact: true })).toHaveCount(0)
  }
})

test('resetting standalone data returns to local onboarding', async ({ page }) => {
  await page.goto('/sign-in')
  await page.evaluate(() => {
    localStorage.setItem(
      'thunderbolt-local-settings',
      JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
    )
  })
  await page.goto('/settings/preferences')
  await page.getByRole('button', { name: 'Reset Database', exact: true }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Reset Local Database?' })
  await confirm.getByRole('button', { name: 'Reset Database', exact: true }).click()
  await expect(page).toHaveURL(/\/chats\/new$/)
  await expect(page.getByRole('heading', { name: 'Connect your AI', exact: true })).toBeVisible()
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state),
  ).toMatchObject({ cloudUrl: '', localMode: true, serverHasAuthenticated: false })
})
