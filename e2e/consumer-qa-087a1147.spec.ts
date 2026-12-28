/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { test, expect } from './test'
import { loginViaEmailCode } from './helpers'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

test('preferred name typed is kept after reload', async ({ page }) => {
  await loginViaEmailCode(page)
  await page.goto('/settings/preferences')
  const name = page.getByRole('textbox', { name: 'Your name' })
  await name.fill('Zed')
  await page.getByRole('radio', { name: 'Light mode' }).click()
  await expect(page.locator('label[aria-label="Modified item"]').filter({ hasText: 'Preferred Name' })).toBeVisible()
  await name.fill('Bobby')
  await name.press('Enter')
  await page.waitForTimeout(2000)
  await page.reload()
  await expect(page.getByRole('textbox', { name: 'Your name' })).toBeVisible()
  await page.waitForTimeout(1500)
  await test.step('bug check', async () => {
    await expect(page.getByRole('textbox', { name: 'Your name' })).toHaveValue('Bobby')
  })
})
