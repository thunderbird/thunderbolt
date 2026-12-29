/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { deTest, expect, test, type Page, type Request, type Route } from './test'
import { collectPageErrors, loginViaOidc, logoutViaSidebar } from './helpers'

// Check the language the server receives on the first request, after a reload and after sign-out.
// The picker can show the right language even when a request used a stale setting.
const oidcVitePort = 1421
const oidcBackendPort = 8002
const oidcOrigin = `http://localhost:${oidcVitePort}`
const backendOrigin = `http://localhost:${oidcBackendPort}`

/** localStorage key of the boot-time locale mirror (src/i18n/active-locale.ts). */
const mirrorKey = 'thunderbolt_locale'

/** German labels shown after the language switch. */
const de = {
  accountMenu: 'Kontomenü',
  language: 'Sprache',
  localization: 'Lokalisierung',
  modifiedItem: 'Geändertes Element',
  defaultSetting: 'Standardeinstellung',
  resetToDefault: 'Auf Standard zurücksetzen',
  logOut: 'Abmelden',
  deleteDataFromDevice: 'Daten vom Gerät löschen',
}

/** Start collecting every request the page issues, in order. */
const collectRequests = (page: Page): Request[] => {
  const requests: Request[] = []
  page.on('request', (request) => requests.push(request))
  return requests
}

/** Read language headers in request order. A reload can cancel a request before its headers arrive. */
const appLanguageHeaders = async (requests: Request[]): Promise<string[]> => {
  const headers: string[] = []
  for (const request of requests) {
    if (!request.url().startsWith(backendOrigin)) {
      continue
    }
    const language = await request.allHeaders().then(
      (all) => all['x-app-language'],
      () => undefined,
    )
    if (language) {
      headers.push(language)
    }
  }
  return headers
}

/** A request's `x-app-language`, or `unreadable` if it was torn down before its headers could be read. */
const readAppLanguage = async (request: Request): Promise<string | null> => {
  try {
    return await request.headerValue('x-app-language')
  } catch {
    return 'unreadable'
  }
}

/** Show which request carried the wrong language when a header assertion fails. */
const describeBackendRequests = async (requests: Request[]): Promise<string> => {
  const lines = await Promise.all(
    requests
      .filter((request) => request.url().startsWith(backendOrigin))
      .map(async (request) => {
        const time = new Date(request.timing().startTime).toISOString().slice(11, 23)
        const language = await readAppLanguage(request)
        return `${time} ${request.method()} ${new URL(request.url()).pathname} ${language}`
      }),
  )
  return `backend requests:\n${lines.join('\n')}`
}

/** Check every language header, including requests sent before the settings finish loading. */
const expectRequestLanguage = async (requests: Request[], language: string) => {
  await expect.poll(async () => (await appLanguageHeaders(requests)).length, { timeout: 30_000 }).toBeGreaterThan(0)
  const languages = new Set(await appLanguageHeaders(requests))
  expect([...languages], await describeBackendRequests(requests)).toEqual([language])
}

/** Echo the requested headers so the browser accepts the mock response. */
const fulfillWithCors = (route: Route): Promise<void> => {
  const req = route.request()
  const cors = {
    'Access-Control-Allow-Origin': oidcOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': req.headers()['access-control-request-headers'] ?? '*',
  }
  if (req.method() === 'OPTIONS') {
    return route.fulfill({ status: 204, headers: cors })
  }
  return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: '[]' })
}

/** Check the language on a request that needs neither a reload nor a live geocoding service. */
const languageHeaderOfLocationSearch = async (page: Page, query: string): Promise<string | null> => {
  const captured = new Promise<string | null>((resolve) => {
    void page.route('**/v1/locations*', async (route) => {
      const isPreflight = route.request().method() === 'OPTIONS'
      const language = route.request().headers()['x-app-language'] ?? null
      await fulfillWithCors(route)
      if (!isPreflight) {
        resolve(language)
      }
    })
  })

  await page.locator('#localization-location-trigger').click()
  await page.locator('[cmdk-input]').fill(query)
  const language = await captured
  await page.keyboard.press('Escape')
  await page.unroute('**/v1/locations*')
  return language
}

const openLocalizationSettings = async (page: Page) => {
  await page.goto('/settings/preferences')
  await expect(page.getByTestId('language')).toBeVisible({ timeout: 30_000 })
}

/** The labels change before the database write finishes. Wait for the modified marker before reloading. */
const pickGerman = async (page: Page) => {
  await page.getByTestId('language').click()
  await page.getByRole('option', { name: 'Deutsch' }).click()
  // The closing picker can take focus from the next control.
  await expect(page.getByTestId('language')).toBeFocused()
  await expect(page.getByText(de.localization)).toBeVisible()
  await expect(page.locator(`label[aria-label="${de.modifiedItem}"]`).filter({ hasText: de.language })).toBeVisible()
}

test.describe('language picker — X-App-Language', () => {
  test.use({ locale: 'en-US' })

  test('picking a language flips the header on in-app requests without a reload', async ({ page }) => {
    const errors = collectPageErrors(page)

    await loginViaOidc(page)
    await openLocalizationSettings(page)

    expect(await languageHeaderOfLocationSearch(page, 'Dublin')).toBe('en')

    await pickGerman(page)

    expect(await languageHeaderOfLocationSearch(page, 'Berlin')).toBe('de')
    expect(await page.evaluate((key) => localStorage.getItem(key), mirrorKey)).toBe('de')

    expect(errors).toEqual([])
  })

  test('a reload boots from the picked language — the first request already carries it', async ({ page }) => {
    await loginViaOidc(page)
    await openLocalizationSettings(page)
    await pickGerman(page)

    const requests = collectRequests(page)
    await page.reload()
    await expect(page.getByText(de.localization)).toBeVisible({ timeout: 30_000 })
    // Loading settings used to overwrite the saved language with English during startup.
    await expectRequestLanguage(requests, 'de')
  })

  test('resetting to auto returns the header to the negotiated language', async ({ page }) => {
    await loginViaOidc(page)
    await openLocalizationSettings(page)
    await pickGerman(page)

    await page.locator(`label[aria-label="${de.modifiedItem}"]`).filter({ hasText: de.language }).click()
    await page.getByRole('button', { name: de.resetToDefault }).click()

    // Reset restores the browser language and clears the modified marker.
    await expect(page.getByText('Localization')).toBeVisible()
    await expect(page.locator('label[aria-label="Default setting"]').filter({ hasText: 'Language' })).toBeVisible()

    expect(await languageHeaderOfLocationSearch(page, 'Dublin')).toBe('en')
  })

  test('signing out with a data wipe clears the language mirror', async ({ page }) => {
    // Each sign-in can take 30 seconds. The wipe also rebuilds the local database.
    test.setTimeout(120_000)
    await loginViaOidc(page)
    await openLocalizationSettings(page)
    await pickGerman(page)
    expect(await page.evaluate((key) => localStorage.getItem(key), mirrorKey)).toBe('de')

    await logoutViaSidebar(page, 'delete', de)

    // After the wipe, the signed-out page saves the browser's language under the same key.
    expect(await page.evaluate((key) => localStorage.getItem(key), mirrorKey)).toBe('en')

    const requests = collectRequests(page)
    await loginViaOidc(page)
    await expectRequestLanguage(requests, 'en')
  })
})

deTest.describe('language picker — fresh non-English browser, no stored setting', () => {
  deTest('negotiates the browser language before any setting exists, never announcing English', async ({ page }) => {
    const errors = collectPageErrors(page)
    const requests = collectRequests(page)

    await loginViaOidc(page)
    await openLocalizationSettings(page)
    await expect(page.getByText(de.localization)).toBeVisible()

    // An unset language used to send the schema default, English, before the first settings write.
    await expectRequestLanguage(requests, 'de')

    // The browser language counts as the default until the user edits it.
    await expect(page.getByTestId('language')).toHaveText('Deutsch')
    await expect(
      page.locator(`label[aria-label="${de.defaultSetting}"]`).filter({ hasText: de.language }),
    ).toBeVisible()

    expect(await page.evaluate((key) => localStorage.getItem(key), mirrorKey)).toBe('de')
    expect(errors).toEqual([])
  })
})
