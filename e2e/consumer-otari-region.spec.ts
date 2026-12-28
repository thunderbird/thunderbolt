/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { loginViaEmailCode } from './helpers'
import { expect, test } from './test'

test.beforeEach(async ({ page }) => {
  await page.route(/^https:\/\/([a-z]+\.)*otari\.(ai|example)\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: 'Otari sign-in' }),
  )
  await loginViaEmailCode(page)
  await page.goto('/settings/connections')
  await page.getByRole('button', { name: 'New Connection', exact: true }).click()
  await page.getByRole('button', { name: 'Otari Models and search', exact: true }).click()
})

test('Otari signs in on the chosen data region', async ({ page }) => {
  const region = page.getByRole('combobox', { name: 'Data region', exact: true })
  await expect(region).toHaveText('United States')
  await region.click()
  await page.getByRole('option', { name: 'European Union', exact: true }).click()
  await expect(region).toHaveText('European Union')
  await page.getByRole('button', { name: 'Connect Otari', exact: true }).click()

  await expect(page).toHaveURL(/^https:\/\/eu\.api\.otari\.ai\/api\/v1\/oauth\/apps\/authorize\?/)
})

test('Otari signs in on a custom URL instead of a data region', async ({ page }) => {
  await page.getByRole('button', { name: 'Custom URL', exact: true }).click()
  await expect(page.getByRole('combobox', { name: 'Data region', exact: true })).toBeHidden()
  await page.getByRole('textbox', { name: 'Server URL', exact: true }).fill('https://otari.example')
  await page.getByRole('button', { name: 'Connect Otari', exact: true }).click()

  await expect(page).toHaveURL(/^https:\/\/otari\.example\/api\/v1\/oauth\/apps\/authorize\?/)
})
