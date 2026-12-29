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

/** Use the browser's locale data for symbols, currency names and clock formatting. */
const expectedLabels = (page: Page) =>
  page.evaluate(() => {
    const symbol = (locale: string, options: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(locale, options).formatToParts(1).find((part) => part.type === options.style)?.value
    const kilometer = { style: 'unit', unit: 'kilometer' } as const
    const euro = new Intl.DisplayNames('de', { type: 'currency' }).of('EUR')
    return {
      metricEn: `Metric (${symbol('en', kilometer)})`,
      metricDe: `Metrisch (${symbol('de', kilometer)})`,
      celsius: `Celsius (${symbol('de', { style: 'unit', unit: 'celsius' })})`,
      time: new Intl.DateTimeFormat('de', { timeStyle: 'short', hour12: false }).format(new Date(2000, 0, 1, 13, 30)),
      currency: `${euro} (${symbol('de', { style: 'currency', currency: 'EUR' })})`,
    }
  })

deTest.describe('localization — unit defaults', () => {
  deTest('seeds German units from the browser region and renders them translated', async ({ page }) => {
    const errors = collectPageErrors(page)

    await loginViaOidc(page)
    await openLocalizationSettings(page)

    const labels = await expectedLabels(page)
    await expect(page.getByTestId('distance-unit')).toHaveText(labels.metricDe)
    await expect(page.getByTestId('temperature-unit')).toHaveText(labels.celsius)
    await expect(page.getByTestId('time-format')).toHaveText(labels.time)
    await expect(page.getByTestId('currency')).toHaveText(labels.currency)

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
    const labels = await expectedLabels(page)
    await expect(page.getByTestId('distance-unit')).toHaveText(labels.metricEn)

    await page.getByLabel('Language').click()
    await page.getByRole('option', { name: 'Deutsch' }).click()

    await expect(page.getByTestId('distance-unit')).toHaveText(labels.metricDe)
    // Only the translated catalog supplies this heading.
    await expect(page.getByText('Lokalisierung')).toBeVisible()

    await expect(page.getByTestId('temperature-unit')).toHaveText(labels.celsius)
  })
})
