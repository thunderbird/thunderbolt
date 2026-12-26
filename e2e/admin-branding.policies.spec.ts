/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, request as playwrightRequest, type Page, type Response } from '@playwright/test'
import { adminBackendUrl, adminTest as test, createAdminApiRequest } from './admin/helpers'

// One branding for the whole organization: the tests run in order, and each seeds what it needs.
// It is org-wide, so only the opt-in `admin-policies` project runs this file, alone.
test.describe.configure({ mode: 'serial' })

// Hooks run even when every test is skipped, so another project must not reset the branding.
const isPoliciesProject = () => (test.info().project.metadata as { adminKey?: string }).adminKey === 'admin-policies'
test.beforeEach(() => {
  test.skip(!isPoliciesProject(), 'runs on the admin-policies project only')
})

test.afterAll(async ({ adminSession }) => {
  if (!isPoliciesProject()) {
    return
  }
  const context = await playwrightRequest.newContext()
  try {
    await createAdminApiRequest(context, adminSession.token).request('PUT', 'admin/branding', {
      branding: {},
      logo: {},
    })
  } finally {
    await context.dispose()
  }
})

const primary = (page: Page) => page.locator('#branding-color-primary')
// Colors and Shadows each have a toggle, and they share the editing mode.
const editingMode = (page: Page, name: string) =>
  page.getByRole('radiogroup', { name: 'Editing mode' }).first().getByRole('radio', { name })
const save = (page: Page) => page.getByRole('button', { name: 'Save changes' })

const isSave = (response: Response) =>
  response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/admin/branding')

/** Saves and waits for the PUT to land, so a reload or a config read sees it. */
const saveAndWait = async (page: Page) => {
  const saved = page.waitForResponse(isSave)
  await save(page).click()
  expect((await saved).ok()).toBe(true)
  await expect(save(page)).toBeDisabled()
}

const openBranding = async (page: Page) => {
  await page.goto('/admin/branding')
  await expect(page.getByRole('heading', { level: 3, name: 'Colors', exact: true })).toBeVisible()
}

// 1x1 transparent PNG.
const pngLogo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

test('editing previews the theme in either mode, and saving keeps it', async ({ page }) => {
  await openBranding(page)
  await primary(page).fill('#ff0000')
  await expect
    .poll(() => page.locator('style#branding').evaluate((style) => style.textContent))
    .toMatch(/--color-primary:\s*#ff0000/i)
  await expect(save(page)).toBeEnabled()

  await editingMode(page, 'Dark mode').click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await editingMode(page, 'Light mode').click()
  await expect(page.locator('html')).not.toHaveClass(/dark/)

  await saveAndWait(page)
  await page.reload()
  await expect(primary(page)).toHaveValue(/#ff0000/i)
})

test('previewing dark mode does not outlast leaving the page', async ({ page }) => {
  await openBranding(page)
  await editingMode(page, 'Dark mode').click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.locator('[data-sidebar="menu-button"]', { hasText: 'Members' }).click()
  await expect(page).toHaveURL(/\/admin\/members/)
  await expect(page.locator('html')).not.toHaveClass(/dark/)
})

test('discard returns to what is saved', async ({ page }) => {
  await openBranding(page)
  // Not #ff0000: the test before saved it, and an unchanged value leaves Save disabled.
  await primary(page).fill('#123456')
  await saveAndWait(page)
  await primary(page).fill('#00ff00')
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(primary(page)).toHaveValue(/#123456/i)
  await expect(save(page)).toBeDisabled()
})

test('a section reset and Reset all return to the defaults once saved', async ({ page }) => {
  await openBranding(page)
  await primary(page).fill('#ff0000')
  await saveAndWait(page)
  await page.getByRole('button', { name: 'Reset Colors' }).click()
  await expect(primary(page)).toHaveValue('')
  await saveAndWait(page)

  await primary(page).fill('#0000ff')
  await saveAndWait(page)

  await page.getByRole('button', { name: 'Reset all' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Reset all' }).click()
  await expect(primary(page)).toHaveValue('')
  await saveAndWait(page)
  await page.reload()
  await expect(primary(page)).toHaveValue('')
})

test('an uploaded logo is served from the config', async ({ page, request }) => {
  await openBranding(page)
  await page.locator('#branding-logo-light').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: pngLogo })
  await expect(page.getByText('logo.png')).toBeVisible()
  await saveAndWait(page)

  const config = await (await request.get(`${adminBackendUrl}/v1/config`)).json()
  const { file } = config.branding.logo.light as { file: string }
  expect((await request.get(`${adminBackendUrl}/v1/config/branding/${file}`)).status()).toBe(200)
})
