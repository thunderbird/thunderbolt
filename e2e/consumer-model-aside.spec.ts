/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test, type Page } from './test'
import { importBackup } from './import-backup'
import { loginViaEmailCode } from './helpers'

/** Import an isolated connection whose catalog is fulfilled locally, without provider credentials. */
const prepareCatalog = async (page: Page, count: number, savedCount = 0) => {
  const email = await loginViaEmailCode(page)
  const connectionId = crypto.randomUUID()
  const url = 'http://localhost:18991/v1'
  await page.route(`${url}/models`, (route) =>
    route.fulfill({
      json: {
        data: Array.from({ length: count }, (_, index) => ({
          id: `catalog-${String(index + 1).padStart(2, '0')}`,
          name: `Catalog model ${index + 1}`,
        })),
      },
    }),
  )
  await importBackup(page, {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    user: { id: 'catalog-layout-fixture', email },
    tables: {
      provider_connections: [
        { id: connectionId, provider: 'custom', name: 'Catalog fixture', authMethod: 'api_key', url, enabled: 1 },
      ],
      provider_connection_secrets: [
        {
          id: connectionId,
          binding: JSON.stringify(['custom', 'api_key', url]),
          credentials: JSON.stringify({ apiKey: 'catalog-layout-key' }),
        },
      ],
      models: Array.from({ length: savedCount }, (_, index) => ({
        id: crypto.randomUUID(),
        providerConnectionId: connectionId,
        provider: 'custom',
        name: `Saved model ${index + 1}`,
        model: `saved-${index + 1}`,
        enabled: 1,
        isSystem: 0,
        toolUsage: 1,
      })),
    },
  })
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`model catalog layout at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('keeps the models field and actions in view while its list scrolls in a popover', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await prepareCatalog(page, 60)

      for (const entry of ['chat', 'settings']) {
        await page.goto(entry === 'chat' ? '/chats/new' : '/settings/models')
        if (entry === 'chat') {
          await page.getByTestId('model-selector-trigger').click()
          await page.getByRole('button', { name: 'Add Model', exact: true }).click()
        } else {
          await page.getByRole('button', { name: 'New Model', exact: true }).click()
        }
        const connection = page.getByRole('combobox', { name: 'Connection', exact: true })
        if (viewport.width >= 768) {
          // Native macOS vibrancy must not make a panel reveal the chat beneath it.
          await page.evaluate(() => document.documentElement.classList.add('mac-vibrancy'))
          const surface = page.locator('aside[data-slot="slide-in-panel"] .bg-panel')
          await expect(surface).toBeVisible()
          const fill = await surface.evaluate((element) => getComputedStyle(element).backgroundColor)
          expect(fill).toMatch(/^rgb\(\d+, \d+, \d+\)$/)
          await page.evaluate(() => document.documentElement.classList.remove('mac-vibrancy'))
        }
        await connection.click()
        await page.getByRole('option', { name: 'Catalog fixture', exact: true }).click()
        const models = page.getByRole('combobox', { name: 'Models', exact: true })
        const add = page.getByRole('button', { name: 'Add models', exact: true })
        const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
        await expect(add).toBeInViewport()
        await expect(cancel).toBeInViewport()

        // The list opens in a popover under the field and scrolls inside it.
        await models.click()
        const options = page.getByRole('option')
        await expect(options).toHaveCount(60)
        await options.last().scrollIntoViewIfNeeded()
        await expect(options.last()).toBeInViewport()
        await page.keyboard.press('Escape')

        if (viewport.width < 768) {
          await page.evaluate(() => document.documentElement.style.setProperty('--kb', '280px'))
          const panelBottom = () =>
            models.evaluate((element) => element.closest('section')!.getBoundingClientRect().bottom)
          await expect.poll(panelBottom).toBeLessThanOrEqual(viewport.height - 279)
          const keyboardAddBox = await add.boundingBox()
          expect(keyboardAddBox!.y + keyboardAddBox!.height).toBeLessThanOrEqual(await panelBottom())
          await expect(models).toBeInViewport()
          await page.evaluate(() => document.documentElement.style.removeProperty('--kb'))

          await page.getByRole('button', { name: 'Enter a model ID', exact: true }).click()
          await page.evaluate(() => document.documentElement.style.setProperty('--kb', '360px'))
          const manualId = page.getByRole('textbox', { name: 'Model ID', exact: true })
          await expect
            .poll(() => manualId.evaluate((element) => element.closest('section')!.getBoundingClientRect().bottom))
            .toBeLessThanOrEqual(viewport.height - 359)
          await manualId.fill('local/model')
          await manualId.scrollIntoViewIfNeeded()
          await expect(add).toBeEnabled()
          const manualBox = await manualId.boundingBox()
          const manualAddBox = await add.boundingBox()
          expect(manualBox!.y + manualBox!.height).toBeLessThanOrEqual(manualAddBox!.y)
          await page.evaluate(() => document.documentElement.style.removeProperty('--kb'))
        }
      }
    })

    test('keeps catalog selections through search and keyboard input, and discards them on cancel', async ({
      page,
    }) => {
      await prepareCatalog(page, 500, 50)
      await page.goto('/settings/models')
      await expect(page.getByRole('button', { name: 'Open Saved model 1', exact: true })).toBeVisible()
      const openCatalog = async () => {
        await page.getByRole('button', { name: 'New Model', exact: true }).click()
        await page.getByRole('combobox', { name: 'Connection', exact: true }).click()
        await page.getByRole('option', { name: 'Catalog fixture', exact: true }).click()
      }
      await openCatalog()
      const models = page.getByRole('combobox', { name: 'Models', exact: true })
      const options = page.getByRole('option')
      const add = page.getByRole('button', { name: 'Add models', exact: true })
      await models.click()
      await expect(options).toHaveCount(500)
      const first = page.getByRole('option', { name: /^Catalog model 1\b/ })
      await first.click()
      await expect(first.locator('svg')).toBeVisible()

      const search = page.getByPlaceholder('Search models…')
      await search.fill('Catalog model 500')
      const last = page.getByRole('option', { name: /^Catalog model 500\b/ })
      await expect(options).toHaveCount(1)
      await last.click()
      await expect(last.locator('svg')).toBeVisible()
      await search.fill('')
      await expect(options).toHaveCount(500)
      await expect(first.locator('svg')).toBeVisible()
      await expect(last.locator('svg')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(models).toHaveText('2 models selected')
      await expect(add).toBeEnabled()

      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(models).toBeHidden()
      await openCatalog()
      await expect(models).toHaveText('Choose models')
      await expect(add).toBeDisabled()
      await models.click()
      await expect(options).toHaveCount(500)
      await expect(first.locator('svg')).toHaveCount(0)
      await expect(last.locator('svg')).toHaveCount(0)
      await first.click()
      await page.keyboard.press('Escape')
      await add.click()
      await expect(models).toBeHidden()
      await expect(page.getByRole('button', { name: 'Open Catalog model 1', exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Open Saved model 1', exact: true })).toBeVisible()
    })
  })
}
