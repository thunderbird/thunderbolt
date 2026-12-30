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

/** Let the app finish binding only after the browser receives the rejection. */
const reloadWithExpiredSession = async (page: Page) => {
  const probe = '**/v1/encryption/canary'
  const binding = '**/v1/devices/me/bind-challenge'
  // Reject only the first probe. A later 401 could hide a missed notification.
  await page.route(probe, (route) => route.fulfill({ status: 401, json: { error: 'Unauthorized' } }), { times: 1 })
  const resume = Promise.withResolvers<void>()
  await page.route(binding, async (route) => {
    await resume.promise
    await route.continue()
  })
  try {
    const [response] = await Promise.all([
      page.waitForResponse(probe, { timeout: 15_000 }),
      page.waitForRequest(binding, { timeout: 15_000 }),
      page.reload(),
    ])
    expect(response.status()).toBe(401)
    await response.finished()
  } finally {
    resume.resolve()
  }
}

test.describe('session expiry on a device that lost its keys', () => {
  test.beforeEach(async ({ page }) => {
    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)

    // A blank page at the same URL keeps storage available and stops background requests from taking the 401.
    await page.route(page.url(), (route) => route.fulfill({ body: '<!doctype html>' }), { times: 1 })
    await page.reload()

    // Keep the device key pair so the app still binds the session on startup.
    await deleteKeyRecords(page, { startsWith: ['thunderbolt_dek_'], equals: ['thunderbolt_ak'] })
  })

  test('prompts sign-in when the canary probe is rejected before the app has mounted', async ({ page }) => {
    await reloadWithExpiredSession(page)
    await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible()
  })

  test('prompts sign-in when the rejection arrives while the cached session is expired and the slot is unbound', async ({
    page,
  }) => {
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

    // The lookup must finish after the app records the expiry and before the sign-in form can open.
    await page.route('**/api/auth/get-session*', async (route) => {
      await page.waitForFunction(() => localStorage.getItem('thunderbolt_session_ended') !== null)
      await route.continue()
    })
    await reloadWithExpiredSession(page)
    await expect(page.getByRole('heading', { name: 'Your session ended', exact: true })).toBeVisible({
      timeout: 40_000,
    })
    await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible()
  })
})
