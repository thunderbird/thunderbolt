/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expectCenteredAccountDialog, openSidebarOnMobile } from './helpers'
import { expect, test } from './test'

type SyncPaintWindow = typeof window & { stopSyncPaintProbe?: () => boolean }

for (const viewport of [
  { width: 320, height: 480 },
  { width: 675, height: 870 },
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`local Cloud sign-in at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width < 768 })

    for (const serverType of ['cloud'] as const) {
      test(`connects to ${serverType} and enables sync after encryption setup without a toggle`, async ({
        page,
      }, testInfo) => {
        const pageErrors: string[] = []
        page.on('pageerror', (error) => pageErrors.push(error.message))
        // Match a fresh consumer native install without bypassing server selection or sign-in.
        await page.addInitScript(() => {
          if (localStorage.getItem('thunderbolt-local-settings')) {
            return
          }
          localStorage.setItem(
            'thunderbolt-local-settings',
            JSON.stringify({ state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false }, version: 1 }),
          )
        })
        await page.goto('/chats/new')
        await expect(page.getByRole('heading', { name: 'Connect your AI', exact: true })).toBeVisible()
        await openSidebarOnMobile(page)
        await page.getByRole('button', { name: 'Sign in', exact: true }).click()
        const account = page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
        const logo = account.getByRole('img', { name: 'Thunderbolt', exact: true })
        await expect(logo).toBeVisible()
        await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
        await expect(account.getByRole('heading', { name: 'Continue with email' })).toBeVisible()
        await expect(account.getByText('Waitlist', { exact: true })).toBeInViewport({ ratio: 1 })
        const field = account.getByRole('textbox', { name: 'Email', exact: true })
        await expectCenteredAccountDialog(account, viewport.width)
        const submit = account.getByRole('button', { name: 'Continue', exact: true })
        await expect(field).toHaveAccessibleDescription('Sign in to use built-in models and sync your chats.')
        await expect(account.getByRole('button', { name: 'Use my own provider' })).toHaveCount(0)
        await expect(account.getByText('or', { exact: true })).toHaveCount(0)
        await expect(submit).toBeDisabled()
        await expect(submit).toHaveCSS('background-image', /linear-gradient/)
        await expect(submit).toBeInViewport({ ratio: 1 })
        await account.screenshot({ path: testInfo.outputPath('cloud-email.png') })
        await expect(page.getByRole('combobox', { name: 'Server', exact: true })).toHaveCount(0)
        const email = `local-${serverType}-${crypto.randomUUID()}@thunderbolt.test`
        await field.fill(email)
        const emailRequest = page.waitForRequest(
          (request) => request.method() === 'POST' && request.url().endsWith('/v1/waitlist/join'),
        )
        await submit.click()
        const request = await emailRequest
        expect(new URL(request.url()).hostname).toBe('localhost')
        expect(request.postDataJSON()).toEqual({ email })
        await page.evaluate(() => {
          const probe = window as SyncPaintWindow
          let running = true
          let appExposed = false
          const sample = () => {
            if (!running) {
              return
            }
            const pending = JSON.parse(sessionStorage.getItem('thunderbolt-sync-setup') ?? 'null')?.state.pending
            if (
              pending &&
              document.querySelector('textarea') &&
              !document.querySelector('[data-testid="sync-setup-backdrop"]') &&
              !document.querySelector('[role="dialog"][data-state="open"]')
            ) {
              appExposed = true
            }
            requestAnimationFrame(sample)
          }
          requestAnimationFrame(sample)
          probe.stopSyncPaintProbe = () => {
            running = false
            return appExposed
          }
        })
        await page.locator('input[autocomplete="one-time-code"]').fill('12345678')

        const syncSetup = page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
        await expect(syncSetup).toBeVisible()
        expect(await page.evaluate(() => (window as SyncPaintWindow).stopSyncPaintProbe?.())).toBe(false)
        await expect
          .poll(async () => (await syncSetup.boundingBox())?.height)
          .toBe(viewport.width < 768 ? viewport.height : 650)
        const wizardBounds = await syncSetup.boundingBox()
        expect(wizardBounds?.width).toBe(viewport.width < 768 ? viewport.width : 512)
        const continueY = (await syncSetup.getByRole('button', { name: 'Continue', exact: true }).boundingBox())!.y
        const progress = syncSetup.getByRole('progressbar', { name: 'Sync setup progress' })
        await expect(progress).toHaveAttribute('aria-valuenow', '1')
        await page.screenshot({ path: testInfo.outputPath('sync-intro.png') })
        const trace = await syncSetup.evaluateHandle((dialog) => {
          const headings: string[] = []
          let detached = false
          let blank = false
          let running = true
          const sample = () => {
            if (!running) {
              return
            }
            detached ||= !dialog.isConnected
            const heading = dialog.querySelector('h2:not(.sr-only)')?.textContent?.trim() ?? ''
            blank ||= !heading
            if (headings.at(-1) !== heading) {
              headings.push(heading)
            }
            requestAnimationFrame(sample)
          }
          sample()
          return {
            stop: () => {
              running = false
              return { headings, detached, blank }
            },
          }
        })
        const lookup = Promise.withResolvers<void>()
        await page.route('**/v1/encryption/canary', async (route) => {
          await lookup.promise
          await route.continue()
        })
        const checking = page.waitForRequest('**/v1/encryption/canary')
        await syncSetup.getByRole('button', { name: 'Continue', exact: true }).click()
        await checking
        await expect(syncSetup.getByRole('heading', { name: 'Set up sync', exact: true })).toBeVisible()
        await expect(syncSetup.getByRole('button', { name: 'Continue', exact: true })).toHaveAttribute(
          'aria-busy',
          'true',
        )
        expect(await syncSetup.boundingBox()).toEqual(wizardBounds)
        lookup.resolve()
        const phrase = syncSetup.getByRole('region', { name: 'Recovery phrase' })
        await expect(phrase).toBeVisible({ timeout: 30_000 })
        await page.unroute('**/v1/encryption/canary')
        await expect(progress).toHaveAttribute('aria-valuenow', '1')
        expect(await syncSetup.boundingBox()).toEqual(wizardBounds)
        const continueButton = syncSetup.getByRole('button', { name: 'Continue', exact: true })
        expect((await continueButton.boundingBox())!.y).toBe(continueY)
        await expect(continueButton).toBeDisabled()
        await page.keyboard.press('Escape')
        await expect(syncSetup).toBeVisible()
        await expect(syncSetup.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0)
        await page.screenshot({ path: testInfo.outputPath('sync-recovery.png'), mask: [phrase] })
        if (viewport.width >= 768) {
          await page.setViewportSize({ width: viewport.width, height: 520 })
          await expect.poll(async () => (await syncSetup.boundingBox())?.height).toBe(488)
          await expect(continueButton).toBeInViewport()
          await page.screenshot({ path: testInfo.outputPath('sync-recovery-short.png'), mask: [phrase] })
          await page.setViewportSize(viewport)
        }
        await syncSetup.getByRole('checkbox').check()
        await continueButton.click()
        await expect(syncSetup.getByRole('heading', { name: 'Sync is on' })).toBeVisible()
        await expect(progress).toHaveAttribute('aria-valuenow', '2')
        expect(await syncSetup.boundingBox()).toEqual(wizardBounds)
        expect(
          await page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.syncEnabled),
        ).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('sync-complete.png') })
        expect(await trace.evaluate((probe) => probe.stop())).toEqual({
          headings: ['Set up sync', 'Save your recovery phrase', 'Sync is on'],
          detached: false,
          blank: false,
        })
        await trace.dispose()
        await syncSetup.getByRole('button', { name: 'Done', exact: true }).click()
        await expect(syncSetup).toBeHidden()
        await openSidebarOnMobile(page)
        await expect(page.getByRole('button', { name: 'Account menu', exact: true })).toBeVisible()
        if (viewport.width < 768) {
          await page.mouse.click(viewport.width * 0.95, viewport.height / 2)
          await expect(page.locator('[data-slot="sidebar"][data-mobile="true"]')).not.toHaveAttribute('data-open')
        }
        await expect(page.locator('textarea')).toBeVisible()
        await expect(page.getByRole('heading', { name: 'Connect your AI', exact: true })).toHaveCount(0)
        expect(
          await page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.syncEnabled),
        ).toBe(true)
        await openSidebarOnMobile(page)
        await page.getByRole('button', { name: 'Account menu', exact: true }).click()
        await expect(page.getByText('Cloud Sync', { exact: true })).toBeVisible()
        await expect(page.getByRole('switch', { name: 'Enable cloud sync' })).toHaveCount(0)
        await page.keyboard.press('Escape')
        await page.goto('/settings/preferences')
        const syncSwitch = page.getByRole('switch', { name: 'Sync This Device With Cloud' })
        await expect(syncSwitch).toBeChecked()
        await syncSwitch.uncheck()
        await page.reload()
        await expect(syncSwitch).not.toBeChecked()
        await expect(page.getByRole('dialog', { name: 'Set up encrypted sync' })).toHaveCount(0)
        expect(pageErrors).toEqual([])
      })
    }
  })
}
