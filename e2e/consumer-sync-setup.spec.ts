/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { loginViaEmailCode, syncSetupDialog } from './helpers'
import { expect, test, type Page } from './test'

type SignInFrameWindow = typeof window & { signInDialogHeadings: string[] }

/** Reopen the sync wizard after the generic sign-in helper defers it. */
const openSyncWizard = async (page: Page, additional = false) => {
  const dialog = syncSetupDialog(page)
  await page.goto('/settings/preferences')
  await page.getByRole('switch', { name: 'Sync This Device With Cloud' }).click()
  await expect(
    dialog.getByRole('heading', { name: additional ? 'Approve this device' : 'Set up sync', exact: true }),
  ).toBeVisible()
  return dialog
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`sync wizard at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width < 768 })

    test('keeps device approval, recovery and completion in one steady frame', async ({
      page,
      browser,
      baseURL,
    }, testInfo) => {
      // Both devices start the app and sign in. WebKit can take over a minute to finish the second setup.
      test.setTimeout(120_000)
      const email = await loginViaEmailCode(page)
      const first = await openSyncWizard(page)
      await first.getByRole('button', { name: 'Continue', exact: true }).click()
      const phrase = first.getByRole('region', { name: 'Recovery phrase' })
      await expect(phrase).toBeVisible()
      const recoveryPhrase = (await phrase.innerText()).trim()
      expect(recoveryPhrase.split(/\s+/)).toHaveLength(24)
      await first.getByRole('checkbox').check()
      await first.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(first.getByRole('heading', { name: 'Sync is on' })).toBeVisible()
      await first.getByRole('button', { name: 'Done', exact: true }).click()
      await expect(first).toBeHidden()

      const secondContext = await browser.newContext({ baseURL, viewport, hasTouch: viewport.width < 768 })
      try {
        const secondPage = await secondContext.newPage()
        // Record every painted sign-in dialog, including one that only flashes before sync setup.
        await secondPage.addInitScript(() => {
          const probe = window as SignInFrameWindow
          probe.signInDialogHeadings = []
          const sample = () => {
            for (const heading of document.querySelectorAll('[role="dialog"][data-state="open"] h2')) {
              const text = heading.textContent?.trim()
              if (text && !probe.signInDialogHeadings.includes(text)) {
                probe.signInDialogHeadings.push(text)
              }
            }
            requestAnimationFrame(sample)
          }
          requestAnimationFrame(sample)
        })
        await loginViaEmailCode(secondPage, email)
        expect(await secondPage.evaluate(() => (window as SignInFrameWindow).signInDialogHeadings)).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/^Welcome/)]),
        )
        expect(await secondPage.evaluate(() => (window as SignInFrameWindow).signInDialogHeadings)).not.toContain(
          'Set up sync',
        )
        await expect(secondPage.getByRole('dialog', { name: 'Welcome', exact: true })).toHaveCount(0)
        const wizard = await openSyncWizard(secondPage, true)
        const expectedHeight = viewport.width < 768 ? viewport.height : 650
        await expect.poll(async () => (await wizard.boundingBox())?.height).toBe(expectedHeight)
        const bounds = await wizard.boundingBox()
        await expect(wizard.getByRole('heading', { name: 'Set up sync', exact: true })).toHaveCount(0)
        await wizard.getByRole('button', { name: 'Go back', exact: true }).click()
        await expect(wizard).toBeHidden()
        await secondPage.getByRole('switch', { name: 'Sync This Device With Cloud' }).click()
        await expect(wizard.getByRole('heading', { name: 'Approve this device' })).toBeVisible()
        await expect.poll(() => wizard.boundingBox()).toEqual(bounds)
        await expect(wizard.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1')
        const recover = wizard.getByRole('button', { name: 'Use my recovery key' })
        await expect(recover).toBeInViewport()
        await secondPage.screenshot({ path: testInfo.outputPath('sync-approval.png') })
        await recover.click()
        await expect(wizard.getByRole('heading', { name: 'Enter recovery phrase' })).toBeVisible()
        await expect.poll(() => wizard.boundingBox()).toEqual(bounds)
        await expect(wizard.getByRole('button', { name: 'Submit' })).toBeDisabled()
        await wizard.getByRole('button', { name: 'Go back' }).click()
        await expect(wizard.getByRole('heading', { name: 'Approve this device' })).toBeVisible()
        await recover.click()
        await wizard.getByRole('textbox').fill(recoveryPhrase)
        await secondPage.screenshot({
          path: testInfo.outputPath('sync-recovery-entry.png'),
          mask: [wizard.getByRole('textbox')],
        })
        await wizard.getByRole('button', { name: 'Submit' }).click()
        await expect(wizard.getByRole('heading', { name: 'Sync is on' })).toBeVisible()
        await expect.poll(() => wizard.boundingBox()).toEqual(bounds)
        await expect(wizard.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2')
        await secondPage.screenshot({ path: testInfo.outputPath('sync-complete.png') })
        await wizard.getByRole('button', { name: 'Done' }).click()
        await expect(wizard).toBeHidden()
        await expect(secondPage.getByRole('switch', { name: 'Sync This Device With Cloud' })).toBeChecked()
      } finally {
        await secondContext.close()
      }
    })
  })
}
