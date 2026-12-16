/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from '@playwright/test'
import { collectPageErrors } from './helpers'

test('deployed preview checks registration, signs in through Keycloak and opens chat', async ({ page, request }) => {
  const previewAuthUrl = process.env.PREVIEW_AUTH_URL
  expect(previewAuthUrl, 'PREVIEW_AUTH_URL must name the trusted Keycloak origin').toBeTruthy()
  const authOrigin = new URL(previewAuthUrl!).origin

  // Allow three minutes for Fargate warm-up in addition to the normal browser budget.
  test.setTimeout(300_000)
  const errors = collectPageErrors(page)

  await expect
    .poll(
      async () => {
        try {
          const response = await request.get(`${process.env.PREVIEW_API_URL}/v1/health`, {
            timeout: 10_000,
          })
          return response.status()
        } catch (error) {
          // DNS and connection failures can also occur while the preview warms up.
          return String(error)
        }
      },
      { timeout: 180_000, intervals: [5_000] },
    )
    .toBe(200)

  await page.goto('/')
  // PR-built pages can imitate Keycloak; verify the authority before reading their DOM.
  await expect(page).toHaveURL((url) => url.origin === authOrigin && url.pathname.startsWith('/realms/thunderbolt/'), {
    timeout: 60_000,
  })
  await expect(page.locator('#username')).toBeVisible({ timeout: 60_000 })
  const loginUrl = page.url()
  const registrationLinks = page.locator('#kc-registration a, a[href*="login-actions/registration"]')
  const offersRegistration = (await registrationLinks.count()) > 0

  // Exercise the registration endpoint directly as well as the sign-in page.
  const formAction = await page.locator('#kc-form-login').getAttribute('action')
  expect(formAction).toBeTruthy()
  const registrationUrl = new URL(formAction!)
  expect(registrationUrl.origin).toBe(authOrigin)
  expect(registrationUrl.pathname).toBe('/realms/thunderbolt/login-actions/authenticate')
  registrationUrl.pathname = '/realms/thunderbolt/login-actions/registration'
  registrationUrl.searchParams.delete('session_code')
  registrationUrl.searchParams.delete('execution')
  const registration = await page.goto(registrationUrl.toString())
  await expect(page).toHaveURL(registrationUrl.toString())
  if (process.env.PREVIEW_WARN_ON_REGISTRATION === 'true' && offersRegistration && registration?.status() === 200) {
    await expect(page.locator('#kc-register-form')).toBeVisible()
    console.warn('::warning::Self-registration is open. Disable User registration in the shared thunderbolt realm.')
  } else {
    expect(offersRegistration).toBe(false)
    expect(registration?.status()).toBe(400)
    await expect(page.locator('#kc-error-message')).toContainText('Registration not allowed')
    await expect(page.locator('#kc-register-form')).toHaveCount(0)
  }

  await page.goto(loginUrl)
  await page.locator('#username').fill('demo', { timeout: 60_000 })
  await page.locator('#password').fill('demo')
  await page.locator('#kc-login').click()
  await expect(page.locator('textarea')).toBeVisible({ timeout: 60_000 })
  expect(errors).toEqual([])
})
