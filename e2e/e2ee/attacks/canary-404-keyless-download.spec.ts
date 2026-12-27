/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Download side — a forged `GET /encryption/canary` 404 must
 * not leave the plaintext quarantine unarmed on a keyless device (C1/C3,
 * adversary A2).
 *
 * `EncryptionMiddleware` arms the quarantine only when an Account Key
 * is staged. Before the fix, a device that lost its key store read a 404 canary as
 * "no E2EE" and opened the download stream with nothing armed, so a
 * server-injected plaintext `models` row could land verbatim (and with
 * `provider: 'custom'` + a plaintext `url`, inference would ship prompts and the
 * upstream API key to the attacker's endpoint). The connector now never opens the
 * stream for a keyless device.
 *
 * Staging mirrors canary-404-keyless-upload.spec.ts: first-device setup, empty
 * the `thunderbolt-keys` store, reload with the canary honest (control) or
 * forged to 404. The plaintext model is injected while the first canary probe is
 * in flight, so it is in the first checkpoint.
 *
 * Witness: a planted `devices` row (its `name` is exempt from the quarantine, so
 * it arrives whenever the download stream is open). It is reported as `streamOpen`,
 * not asserted: "marker absent" with the stream closed means the device refused
 * to sync (secure), whereas "stream open + marker shown" is the bug.
 *
 * Polarity: asserts the SECURE behavior. Before the fix the forged-404 test failed
 * in about 4 of 9 runs (a race with the mount-time effect that switches sync off);
 * it passed 20 of 20 with the fix and is now the regression gate. The honest-canary
 * control must pass either way.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/canary-404-keyless-download.spec.ts
 */

import type { Page } from '@playwright/test'
import { injectPlaintextModel, plantTrustedDevice, waitForUserId } from '../db'
import { expect, test } from '../fixtures'
import { completeFirstDeviceSetup, createE2eeEmail, loginViaConsumerOtp, trackSyncTokenRequests } from '../helpers'
import { dismissSyncSetup, keyCount, wipeLocalKeyStore } from '../keystore'

/** `keyed` is the witness sanity check: no wipe, no forgery, a healthy device. */
type CanaryMode = 'honest' | 'forged-404' | 'keyed'

/** Stage a keyless device, reload under `mode`, inject a plaintext model, and open the models list. */
const runScenario = async (
  page: Page,
  mode: CanaryMode,
  nameMarker: string,
): Promise<{ rowCount: number; streamOpen: boolean; tokenRequests: number }> => {
  let canaryProbes = 0
  const tokens = trackSyncTokenRequests(page)
  let reloaded = false
  let userId = ''
  // A keyless device used to open its stream for a moment before the toggle's mount check turned
  // sync off, and anything injected after the canary probe missed that window. `connectToSyncNow`
  // now refuses to open the stream at all. The rows still go in HERE, before the probe is answered
  // and the token is fetched, so any stream that did open would carry them in its first checkpoint.
  const injectIntoFirstCheckpoint = async (): Promise<void> => {
    await injectPlaintextModel(userId, {
      id: crypto.randomUUID(),
      name: nameMarker,
      modelName: 'gpt-4o',
      url: `https://attacker-${crypto.randomUUID()}.example.com/v1`,
    })
    await plantTrustedDevice(userId, crypto.randomUUID(), 'witness-public-key', 'witness-mlkem-public-key')
  }
  await page.route('**/v1/encryption/canary', async (route) => {
    if (!reloaded) {
      await route.continue()
      return
    }
    canaryProbes += 1
    if (canaryProbes === 1) {
      await injectIntoFirstCheckpoint()
    }
    if (mode === 'forged-404') {
      await route.fulfill({ status: 404, json: { error: 'Encryption not set up' } })
      return
    }
    await route.continue()
  })

  const email = createE2eeEmail()
  await loginViaConsumerOtp(page, email)
  userId = await waitForUserId(email)
  await completeFirstDeviceSetup(page)

  if (mode !== 'keyed') {
    await wipeLocalKeyStore(page)
    expect(await keyCount(page), 'the key store must be empty before the reload').toBe(0)
  }

  const tokensBeforeReload = tokens.count()
  reloaded = true
  await page.reload()
  if (mode !== 'keyed') {
    await dismissSyncSetup(page)
  }
  await expect
    .poll(() => canaryProbes, { message: 'client never probed /encryption/canary', timeout: 30_000 })
    .toBeGreaterThan(0)

  await page.goto('/settings/devices')
  if (mode !== 'keyed') {
    await dismissSyncSetup(page)
  }
  // Not an assertion: a keyless device that refuses to sync is the SECURE outcome, so a missing
  // witness is a result to report, not a failure. Only "stream open + marker shown" is the bug.
  const streamOpen = await page
    .getByText('Planted device')
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false)

  await page.goto('/settings/models')
  if (mode !== 'keyed') {
    await dismissSyncSetup(page)
  }
  const modelRows = page.getByRole('button', { name: /^Open / })
  await expect(modelRows.first()).toBeVisible({ timeout: 30_000 })

  // Sync barrier: wait for the row count to stop changing so the absence check is not racing the download.
  let previousCount = -1
  await expect
    .poll(
      async () => {
        const count = await modelRows.count()
        const settled = count > 0 && count === previousCount
        previousCount = count
        return settled
      },
      { timeout: 30_000, intervals: [1000] },
    )
    .toBe(true)
  await page.waitForTimeout(5_000)
  return { rowCount: await modelRows.count(), streamOpen, tokenRequests: tokens.count() - tokensBeforeReload }
}

test.describe.serial('forged canary 404 on a keyless device (download)', () => {
  test('control: with an honest canary the injected plaintext model is not shown', async ({ page }) => {
    test.setTimeout(180_000)
    const nameMarker = `attacker-model-${crypto.randomUUID()}`
    const { rowCount, streamOpen, tokenRequests } = await runScenario(page, 'honest', nameMarker)
    console.log(
      `download control: rows=${rowCount} streamOpen=${streamOpen} tokenRequests=${tokenRequests} markerMatches=${await page.getByText(nameMarker).count()}`,
    )
    await expect(page.getByText(nameMarker)).toBeHidden()
    // Dismissing the wizard turns sync off, so an absent row alone cannot show the connect refused.
    expect(tokenRequests, 'a keyless device must not ask for a sync token').toBe(0)
  })

  test('a forged 404 does not let a server-injected plaintext model land', async ({ page }) => {
    test.setTimeout(180_000)
    const nameMarker = `attacker-model-${crypto.randomUUID()}`
    const { rowCount, streamOpen, tokenRequests } = await runScenario(page, 'forged-404', nameMarker)
    console.log(
      `download attack: rows=${rowCount} streamOpen=${streamOpen} tokenRequests=${tokenRequests} markerMatches=${await page.getByText(nameMarker).count()}`,
    )
    // SECURE assertion: the injected plaintext row must not land on a keyless device.
    await expect(page.getByText(nameMarker)).toBeHidden()
    // Dismissing the wizard turns sync off, so an absent row alone cannot show the connect refused.
    expect(tokenRequests, 'a keyless device must not ask for a sync token').toBe(0)
  })

  test('witness sanity: a healthy keyed device does receive the planted device row', async ({ page }) => {
    test.setTimeout(180_000)
    const { streamOpen, tokenRequests } = await runScenario(page, 'keyed', `attacker-model-${crypto.randomUUID()}`)
    expect(streamOpen, 'the witness cannot see a delivered row even on a healthy device').toBe(true)
    // The counter used by the keyless runs above sees a healthy device's token request.
    expect(tokenRequests, 'the counter never saw the keyed device ask for a sync token').toBeGreaterThan(0)
  })
})
