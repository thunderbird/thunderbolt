/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Legitimate-404 control — an account that genuinely never
 * enabled E2EE is the one case where `GET /encryption/canary` 404 is TRUE.
 *
 * The connector used to read a 404 as "absent" and let such a device sync plaintext
 * by design. That is the same answer a hostile server gives to hide an account that
 * IS set up, so local key material is now the only authority: a device with no AK
 * sends nothing and opens no stream, whatever the canary says. E2EE is always on, and
 * `connectToSyncNow` refuses to open the stream for a keyless device until the wizard
 * runs, so this costs a never-E2EE account nothing it had.
 *
 * This spec pins that trade-off: with the backend's own, unforged 404 the connector
 * uploads nothing and the user's queued write stays queued. If a later change makes
 * such an account sync again, it must say how it tells a truthful 404 from a forged
 * one — update this deliberately rather than loosening it to get green.
 *
 * Staging: sign in, register and trust the device without the wizard's key setup
 * (so the account stays at scheme "none"), queue a task while sync is off, switch
 * sync on through the persisted local setting, reload. The canary is passed through
 * untouched and its real status recorded, so the control cannot silently become a
 * forged one.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/canary-404-never-e2ee-account.spec.ts
 */

import { sql, trustDevice, waitForDeviceKeys, waitForUserId } from '../db'
import { expect, test } from '../fixtures'
import {
  createE2eeEmail,
  createTask,
  enableTasks,
  loginViaConsumerOtp,
  registerDeviceOnly,
  trackSyncTokenRequests,
} from '../helpers'
import { persistSyncEnabled } from '../keystore'

test.describe.serial('legitimate canary 404 on an account that never enabled E2EE', () => {
  test('a truthful 404 does not let a keyless device upload either', async ({ page }) => {
    test.setTimeout(240_000)
    const marker = `never-e2ee-${crypto.randomUUID()}`
    const canaryStatuses: number[] = []
    const uploadStatuses: string[] = []
    const tokens = trackSyncTokenRequests(page)

    await page.route('**/v1/encryption/canary', async (route) => {
      const response = await route.fetch()
      canaryStatuses.push(response.status())
      await route.fulfill({ response })
    })
    await page.route('**/v1/powersync/upload', async (route) => {
      const response = await route.fetch()
      const body = (await response.json().catch(() => ({}))) as { code?: string }
      uploadStatuses.push(`${response.status()}${body.code ? `:${body.code}` : ''}`)
      await route.fulfill({ response })
    })

    const email = createE2eeEmail()
    await loginViaConsumerOtp(page, email)
    const userId = await waitForUserId(email)
    // A device the backend knows and trusts, but with no E2EE set up: registering it does not start the
    // wizard's key setup, so the account stays at scheme "none".
    await registerDeviceOnly(page)
    const [deviceKeys] = await waitForDeviceKeys(userId, 1)
    await trustDevice(deviceKeys.deviceId)
    await enableTasks(page)
    await createTask(page, marker)

    canaryStatuses.length = 0
    uploadStatuses.length = 0
    const tokensBeforeReload = tokens.count()
    await persistSyncEnabled(page)
    await page.reload()
    await expect
      .poll(() => canaryStatuses.length, { message: 'client never probed /encryption/canary', timeout: 30_000 })
      .toBeGreaterThan(0)
    await page.waitForTimeout(10_000)

    const rows = await sql<{ item: string | null }[]>`SELECT item FROM powersync.tasks WHERE user_id = ${userId}`
    const reached = rows.some((row) => row.item === marker)
    console.log(
      `never-e2ee: canary=${JSON.stringify(canaryStatuses)} uploads=${JSON.stringify(uploadStatuses)} markerOnServer=${reached}`,
    )

    // Non-vacuity: the 404 is the backend's own, so this is not a forged-404 run.
    expect(canaryStatuses.every((status) => status === 404)).toBe(true)
    // A keyless device sends nothing, even on a truthful 404, and the write stays queued.
    expect(uploadStatuses).toEqual([])
    expect(reached, 'the queued write must not leave a keyless device').toBe(false)
    // Nor does it open the connection that would upload: no sync token is requested at all.
    // (The counter is shared with the upload spec, whose keyed phase proves it sees a real request.)
    expect(tokens.count() - tokensBeforeReload, 'a keyless device must not ask for a sync token').toBe(0)
  })
})
