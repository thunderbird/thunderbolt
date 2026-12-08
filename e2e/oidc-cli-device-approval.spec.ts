/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { collectPageErrors } from './helpers'
import { expect, test } from './test'

// The OIDC backend in playwright.config.ts; the test plays the CLI against it.
const authUrl = 'http://localhost:8002/v1/api/auth'

test('a signed-out visitor returns to the CLI approval after the SSO redirect', async ({ page, request }) => {
  const pageErrors = collectPageErrors(page)
  const codeResponse = await request.post(`${authUrl}/device/code`, { data: { client_id: 'thunderbolt-cli' } })
  expect(codeResponse.ok()).toBe(true)
  const { user_code: userCode } = (await codeResponse.json()) as { user_code: string }

  await page.goto(`/device?user_code=${encodeURIComponent(userCode)}`)
  await expect(page.getByText('Sign in to continue', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  // Leaves the app for the identity provider, which lands back on `/`.
  await page.getByRole('button', { name: 'Continue with organization', exact: true }).click()

  const approval = page.getByRole('dialog').filter({ hasText: 'Approve CLI sign-in?' })
  await expect(approval.getByText(userCode, { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page).toHaveURL((url) => url.pathname === '/device' && url.searchParams.get('user_code') === userCode)
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Sign-in approved', { exact: true })).toBeVisible()
  expect(pageErrors).toEqual([])
})
