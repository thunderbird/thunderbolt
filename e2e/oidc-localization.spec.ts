/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { deTest, expect, test, type Page } from './test'
import { collectPageErrors, loginViaOidc } from './helpers'

// Unit tests mock the catalogs and database subscriptions. The browser loads translated labels
// and updates them when the app saves the region defaults.
const openLocalizationSettings = async (page: Page) => {
  await page.goto('/settings/preferences')
  await expect(page.getByTestId('distance-unit')).toBeVisible({ timeout: 30_000 })
}

deTest.describe('localization — unit defaults', () => {
  deTest('seeds German units from the browser region and renders them translated', async ({ page }) => {
    const errors = collectPageErrors(page)

    await loginViaOidc(page)
    await openLocalizationSettings(page)

    await expect(page.getByTestId('distance-unit')).toHaveText('Metrisch (km)')
    await expect(page.getByTestId('temperature-unit')).toHaveText('Celsius (°C)')
    await expect(page.getByTestId('time-format')).toHaveText('13:30')
    await expect(page.getByTestId('currency')).toHaveText('Euro (€)')

    expect(errors).toEqual([])
  })
})

test.describe('localization — language switching', () => {
  // Ireland uses the English catalog and metric units, so switching to German changes the distance label.
  test.use({ locale: 'en-IE' })

  test('re-labels the unit rows without a reload', async ({ page }) => {
    // WebKit normalizes en-IE to en-GB. Keep Ireland as the browser region.
    await page.addInitScript(() => Object.defineProperty(navigator, 'languages', { get: () => ['en-IE'] }))
    await loginViaOidc(page)
    await openLocalizationSettings(page)

    expect(await page.evaluate(() => navigator.languages[0])).toBe('en-IE')
    await expect(page.getByTestId('distance-unit')).toHaveText('Metric (km)')

    await page.getByLabel('Language').click()
    await page.getByRole('option', { name: 'Deutsch' }).click()

    await expect(page.getByTestId('distance-unit')).toHaveText('Metrisch (km)')
    // Only the translated catalog supplies this heading.
    await expect(page.getByText('Lokalisierung')).toBeVisible()

    await expect(page.getByTestId('temperature-unit')).toHaveText('Celsius (°C)')
  })
})
