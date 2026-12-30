/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * What a signed-in device that holds no keys shows and offers.
 *
 * `connectToSyncNow` refuses to open the stream without a keyring, but leaves the saved sync
 * preference on so the re-enrollment prompt can offer recovery. Dismissing that wizard without
 * recovering is a decision to stay offline, so it turns the preference off: the sidebar and
 * Preferences then show sync as off, the wizard stops reopening on every launch, and the
 * Preferences switch is the way back in. A wizard closed after an error (a wiped key store opens
 * it on "Failed to unwrap account key") is not that decision and leaves the preference alone,
 * which `sync-setup-modal.test.tsx` covers, so the first spec uses a device waiting for approval,
 * whose wizard opens without one.
 *
 * A keyless device never builds a connector, so the canary probe it runs at boot is the only request
 * that can tell it the session expired. That 401 can come back before the app has mounted the
 * listener for it, and it must still end in the sign-in prompt.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh keyless-sync-state.spec.ts
 */

import type { Page } from '@playwright/test'
import { waitForUserId } from './db'
import { expect, test } from './fixtures'
import { completeFirstDeviceSetup, createE2eeEmail, createIsolatedDevice, loginViaConsumerOtp } from './helpers'
import { deleteKeyRecords, dismissSyncSetup, persistSyncEnabled } from './keystore'

/** Read the persisted sync preference, not the switch's displayed state. */
const savedSyncPreference = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.syncEnabled as boolean)

test.describe.serial('sync state on a device that holds no keys', () => {
  test('dismissing recovery turns sync off everywhere, and the Settings switch reopens the wizard', async ({
    browser,
    page,
  }) => {
    test.setTimeout(240_000)

    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)

    // A second device signed into the encrypted account holds no keys until the first approves it.
    const device = await createIsolatedDevice(browser, 'firefox')
    try {
      const second = device.page
      await loginViaConsumerOtp(second, email)
      await persistSyncEnabled(second)
      await second.reload()
      // The re-enrollment prompt opens the wizard on its own, with the preference still on.
      const wizard = second.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
      await expect(wizard).toBeVisible()
      expect(await savedSyncPreference(second)).toBe(true)

      await dismissSyncSetup(second)
      await expect.poll(() => savedSyncPreference(second)).toBe(false)

      await second.getByRole('button', { name: 'Account menu', exact: true }).click()
      const menu = second.getByRole('dialog', { name: 'Account menu', exact: true })
      await expect(menu.getByText('Sync is off. You can enable it in Settings.')).toBeVisible()
      await expect(menu.getByRole('button', { name: /Retry/ })).toHaveCount(0)

      await second.goto('/settings/preferences')
      // Off now, so a fresh launch no longer reopens the wizard.
      await expect(wizard).toBeHidden()
      const syncSwitch = second.getByRole('switch', { name: 'Sync This Device With Cloud' })
      await expect(syncSwitch).not.toBeChecked()

      await syncSwitch.click()
      await expect(wizard).toBeVisible()
      await wizard.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(wizard).toBeHidden()
      await expect(syncSwitch).not.toBeChecked()
    } finally {
      await device.context.close()
    }
  })
})

test.describe('session expiry on a device that lost its keys', () => {
  test('prompts sign-in when the canary probe is rejected before the app has mounted', async ({ page }) => {
    test.setTimeout(240_000)

    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)
    // Lose the account key and the wrapped DEKs but keep the device key pair: boot then binds the session
    // before it renders, which gives this spec a request to hold.
    await deleteKeyRecords(page, { startsWith: ['thunderbolt_dek_'], equals: ['thunderbolt_ak'] })

    // The session is dead as far as the server is concerned, but only the boot probe is told so: the
    // app's later canary reads would raise the sign-in prompt themselves and hide the lost event.
    // The probe is answered at once while the app is still starting, so the rejection arrives before
    // anything has mounted to listen for it.
    let canaryProbes = 0
    await page.route('**/v1/encryption/canary', async (route) => {
      canaryProbes += 1
      if (canaryProbes > 1) {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unauthorized' }),
      })
    })
    await page.route('**/v1/devices/me/bind-challenge', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 4_000))
      await route.continue()
    })
    await page.reload()

    await expect.poll(() => canaryProbes, { message: 'the keyless boot never probed the session' }).toBeGreaterThan(0)
    // The sign-in page and the dialog both show this form.
    await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible()
  })

  test('prompts sign-in when the rejection arrives while the cached session is expired and the slot is unbound', async ({
    page,
  }) => {
    test.setTimeout(240_000)

    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)
    await deleteKeyRecords(page, { startsWith: ['thunderbolt_dek_'], equals: ['thunderbolt_ak'] })

    // A cached session past its expiry cannot stand in for `/get-session`, so the reloaded tab opens its
    // account's slot `unbound` and renders nothing but the waiting screen until the server answers.
    const expired = await page.evaluate(() => {
      const key = 'thunderbolt_session_cache'
      const cached = JSON.parse(localStorage.getItem(key) ?? 'null') as { session?: { expiresAt?: string } } | null
      if (!cached?.session) {
        return false
      }
      cached.session.expiresAt = new Date(Date.now() - 60_000).toISOString()
      localStorage.setItem(key, JSON.stringify(cached))
      return true
    })
    expect(expired, 'the signed-in device had no cached session to expire').toBe(true)

    let canaryProbes = 0
    await page.route('**/v1/encryption/canary', async (route) => {
      canaryProbes += 1
      if (canaryProbes > 1) {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unauthorized' }),
      })
    })
    // The probe is rejected before the app mounts, and the session answer arrives after the listener
    // has handled it, so the handler runs while no modal provider exists to receive its request.
    await page.route('**/v1/devices/me/bind-challenge', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 4_000))
      await route.continue()
    })
    await page.route('**/api/auth/get-session*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 10_000))
      await route.continue()
    })
    await page.reload()

    await expect.poll(() => canaryProbes, { message: 'the keyless boot never probed the session' }).toBeGreaterThan(0)
    // The empty chat can show the notice without the sign-in form.
    await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible({
      timeout: 40_000,
    })
    await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible()
  })
})
