/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test, type Page } from './test'
import { importBackup } from './import-backup'
import { collectPageErrors, loginViaEmailCode } from './helpers'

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
        // Only chat's quick-create uses the side panel; Settings opens the form as a page.
        if (entry === 'chat' && viewport.width >= 768) {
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

// Chat's Add Model is a quick-create panel: its host and body load lazily the first time.
test('cold and warm quick-create panels animate continuously through opening, closing, and reopening', async ({
  page,
}, testInfo) => {
  test.skip(
    (page.viewportSize()?.width ?? 1280) < 768,
    'Phones open quick-create as a full-screen dialog, which has no slide-in motion',
  )
  const errors = collectPageErrors(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const requested = new Set<string>()
  const hostGate = Promise.withResolvers<void>()
  const panelGate = Promise.withResolvers<void>()
  await page.route(/\/create-item-host[^/]*\.(?:tsx|js)(?:\?|$)/, async (route) => {
    requested.add('host')
    await hostGate.promise
    await route.continue()
  })
  await page.route(/\/create-model-panel[^/]*\.(?:tsx|js)(?:\?|$)/, async (route) => {
    requested.add('panel')
    await panelGate.promise
    await route.continue()
  })
  try {
    await loginViaEmailCode(page)
    await page.goto('/chats/new')
    const openAddModel = async () => {
      await page.getByTestId('model-selector-trigger').click()
      await page.getByRole('button', { name: 'Add Model', exact: true }).click()
    }
    const surface = page.locator('aside[data-slot="slide-in-panel"]')
    const panelBody = surface.getByRole('combobox', { name: 'Connection', exact: true })
    const trace = await page.evaluateHandle(() => {
      const elements: Element[] = []
      const state = {
        running: true,
        phase: 'cold',
        samples: [] as { phase: string; width: number; identity: number }[],
      }
      const sample = () => {
        if (!state.running) {
          return
        }
        const element = document.querySelector('aside[data-slot="slide-in-panel"]')
        if (element) {
          if (!elements.includes(element)) {
            elements.push(element)
          }
          state.samples.push({
            phase: state.phase,
            width: element.getBoundingClientRect().width,
            identity: elements.indexOf(element),
          })
        }
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
      return state
    })
    // Let the provider's opening frames elapse while each lazy layer is still blocked.
    const advancePaints = () =>
      page.evaluate(async () => {
        for (const frame of [0, 1, 2, 3]) {
          await new Promise<number>((resolve) => requestAnimationFrame(() => resolve(frame)))
        }
      })
    const waitForMotion = () =>
      expect
        .poll(() =>
          surface.evaluate(
            (element) => element.getAnimations().filter((animation) => animation.playState === 'running').length,
          ),
        )
        .toBe(0)
    await openAddModel()
    await expect.poll(() => requested.has('host')).toBe(true)
    await advancePaints()
    await expect(surface).toHaveCount(0)
    hostGate.resolve()
    await expect.poll(() => requested.has('panel')).toBe(true)
    await advancePaints()
    await expect(surface).toHaveCount(0)
    panelGate.resolve()
    await expect(panelBody).toBeVisible()
    await waitForMotion()
    const fullWidth = (await surface.boundingBox())!.width
    await trace.evaluate((state) => {
      state.phase = 'closing'
    })
    await surface.getByRole('button', { name: 'Close details', exact: true }).click()
    await expect(surface).toHaveCount(0)
    await trace.evaluate((state) => {
      state.phase = 'warm'
    })
    await openAddModel()
    await expect(panelBody).toBeVisible()
    await waitForMotion()
    const samples = await trace.evaluate((state) => {
      state.running = false
      return state.samples
    })
    await testInfo.attach('quick-create-motion.json', {
      body: JSON.stringify(samples),
      contentType: 'application/json',
    })
    for (const phase of ['cold', 'warm', 'closing']) {
      const frames = samples.filter((sample) => sample.phase === phase)
      expect(new Set(frames.map((sample) => sample.identity)).size).toBe(1)
      expect(frames.filter(({ width }) => width > 1 && width < fullWidth - 1).length).toBeGreaterThanOrEqual(2)
      for (const [index, frame] of frames.entries()) {
        const previous = frames[index - 1]
        if (!previous) {
          continue
        }
        if (phase === 'closing') {
          expect(frame.width).toBeLessThanOrEqual(previous.width + 1)
        } else {
          expect(frame.width).toBeGreaterThanOrEqual(previous.width - 1)
        }
      }
    }
    expect(errors).toEqual([])
  } finally {
    hostGate.resolve()
    panelGate.resolve()
  }
})
