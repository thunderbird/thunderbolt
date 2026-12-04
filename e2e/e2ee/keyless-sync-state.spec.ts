/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * THU-981 — what a signed-in device that lost its keys shows and offers.
 *
 * `connectToSyncNow` refuses to open the stream without a keyring, but leaves the saved sync
 * preference on so the re-enrollment prompt can offer recovery. The sidebar must not claim sync is
 * running in that state: it shows sync as off, and its Retry button opens the setup wizard
 * (a reconnect could not succeed without keys). The Preferences switch agrees with it.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh keyless-sync-state.spec.ts
 */

import { waitForUserId } from './db'
import { expect, test } from './fixtures'
import { completeFirstDeviceSetup, createE2eeEmail, loginViaConsumerOtp } from './helpers'
import { dismissSyncSetup, wipeLocalKeyStore } from './keystore'

test.describe.serial('THU-981 — sidebar sync state on a device that lost its keys', () => {
  test('shows sync as off in the sidebar and Preferences, and Retry opens the setup wizard', async ({ page }) => {
    test.setTimeout(240_000)

    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)

    await wipeLocalKeyStore(page)
    await page.reload()
    // The re-enrollment prompt opens the wizard on its own; dismiss it as a user would.
    await dismissSyncSetup(page)

    await page.getByRole('button', { name: 'Account menu', exact: true }).click()
    const menu = page.getByRole('dialog', { name: 'Account menu', exact: true })
    await expect(menu.getByRole('switch', { name: 'Enable cloud sync' })).not.toBeChecked()
    await expect(menu.getByText('Keep your data synced across devices.')).toBeVisible()

    await menu.getByRole('button', { name: /Retry/ }).click()
    const wizard = page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
    await expect(wizard).toBeVisible()
    await wizard.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(wizard).toBeHidden()

    await page.goto('/settings/preferences')
    await dismissSyncSetup(page)
    await expect(page.getByRole('switch', { name: 'Sync This Device With Cloud' })).not.toBeChecked()
  })
})
