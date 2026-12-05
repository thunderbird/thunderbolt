/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * THU-981 — what a signed-in device that lost its keys shows and offers.
 *
 * `connectToSyncNow` refuses to open the stream without a keyring, but leaves the saved sync
 * preference on so the re-enrollment prompt can offer recovery. Dismissing that wizard without
 * recovering is a decision to stay offline, so it turns the preference off: the sidebar and
 * Preferences then show sync as off, the wizard stops reopening on every launch, and the switch is
 * the way back in.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh keyless-sync-state.spec.ts
 */

import type { Page } from '@playwright/test'
import { waitForUserId } from './db'
import { expect, test } from './fixtures'
import { completeFirstDeviceSetup, createE2eeEmail, loginViaConsumerOtp } from './helpers'
import { dismissSyncSetup, wipeLocalKeyStore } from './keystore'

/** Read the persisted sync preference, not the switch's displayed state. */
const savedSyncPreference = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.syncEnabled as boolean)

test.describe.serial('THU-981 — sync state on a device that lost its keys', () => {
  test('dismissing recovery turns sync off everywhere, and the switch reopens the wizard', async ({ page }) => {
    test.setTimeout(240_000)

    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)
    expect(await savedSyncPreference(page)).toBe(true)

    await wipeLocalKeyStore(page)
    await page.reload()
    // The re-enrollment prompt opens the wizard on its own, with the preference still on.
    const wizard = page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
    await expect(wizard).toBeVisible()
    expect(await savedSyncPreference(page)).toBe(true)

    await dismissSyncSetup(page)
    await expect.poll(() => savedSyncPreference(page)).toBe(false)

    await page.getByRole('button', { name: 'Account menu', exact: true }).click()
    const menu = page.getByRole('dialog', { name: 'Account menu', exact: true })
    await expect(menu.getByRole('switch', { name: 'Enable cloud sync' })).not.toBeChecked()
    await expect(menu.getByText('Keep your data synced across devices.')).toBeVisible()
    await expect(menu.getByRole('button', { name: /Retry/ })).toHaveCount(0)

    await menu.getByRole('switch', { name: 'Enable cloud sync' }).click()
    await expect(wizard).toBeVisible()
    await wizard.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(wizard).toBeHidden()

    await page.goto('/settings/preferences')
    // Off now, so a fresh launch no longer reopens the wizard.
    await expect(wizard).toBeHidden()
    await expect(page.getByRole('switch', { name: 'Sync This Device With Cloud' })).not.toBeChecked()
  })
})
