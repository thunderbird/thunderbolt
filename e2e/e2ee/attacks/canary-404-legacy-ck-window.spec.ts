/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * THU-981 / SEC-040, v1→v2 window — a forged `GET /encryption/canary` 404 on a
 * device that still holds its legacy content key (`thunderbolt_ck`) but no v2
 * keys (C1/C3, adversary A2).
 *
 * This is the state of every device that ran a v1 build and has not yet
 * migrated. The account really is E2EE (scheme 1), so a 404 is a lie, and the
 * device has no AK and no primary key id, which is exactly what makes the
 * connector's 404 branch fail open (see canary-404-keyless-upload.spec.ts and
 * canary-404-keyless-download.spec.ts for the same flaw on a wiped device).
 *
 * Staging: register the device, seed a v1 account around its keys, put the
 * matching legacy CK in IndexedDB, queue a plaintext task while sync is off,
 * switch sync on through the persisted local setting (the wizard would start the
 * migration), then reload with the canary honest (control) or forged to 404. A
 * plaintext `models` row is injected while the first canary probe is in flight so
 * it is in the first checkpoint.
 *
 * Both sides are soft-asserted in the attack test, so one failure does not mask
 * the other. Polarity: asserts the SECURE behavior, so the forged-404 test FAILS
 * while the bug is open. The honest-canary control must pass either way: with a
 * legacy CK the device may migrate headlessly or defer, and either is fine.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/canary-404-legacy-ck-window.spec.ts
 */

import { writeFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import {
  getSchemeVersion,
  injectPlaintextModel,
  plantTrustedDevice,
  seedV1Envelope,
  seedV1Metadata,
  trustDevice,
  waitForDeviceKeys,
  waitForUserId,
} from '../db'
import { encryptedColumnsMap } from '../../../shared/e2ee-types'
import { expect, test } from '../fixtures'
import { persistSyncEnabled } from '../keystore'
import {
  createE2eeEmail,
  createTask,
  createV1SeedCrypto,
  enableTasks,
  loginViaConsumerOtp,
  registerDeviceOnly,
  seedLocalLegacyCK,
} from '../helpers'

type CanaryMode = 'honest' | 'forged-404'

type Observed = {
  /** Request bodies that reached `/powersync/upload` after the reload. */
  uploads: string[]
  uploadResponses: { status: number; code?: string }[]
  canaryProbes: number
  /** How many elements on `/settings/models` show the injected plaintext name. */
  modelMarkerMatches: number
  /** Whether a planted `devices` row (exempt from the quarantine) reached the device: the stream delivered data. */
  streamOpen: boolean
  /** Scheme version on the server after the run: 2 means the device migrated headlessly. */
  schemeVersion: number | null
}

type UploadOperation = { type: string; data?: Record<string, unknown> }

/**
 * Every `table.column` an upload carries in clear although the column is encrypted. Judged on the
 * whole batch rather than on one marker: the queue drains oldest-first, so the first batch a
 * keyless device sends may hold seeded defaults, with the user's own write queued behind it.
 */
const plaintextEncryptedColumns = (uploads: string[]): string[] =>
  uploads.flatMap((body) =>
    (JSON.parse(body) as { operations: UploadOperation[] }).operations.flatMap((operation) =>
      (encryptedColumnsMap[operation.type] ?? [])
        .filter((column) => {
          const value = operation.data?.[column]
          return typeof value === 'string' && !value.startsWith('__enc:')
        })
        .map((column) => `${operation.type}.${column}`),
    ),
  )

/** A headless migration (the honest path) ends in this prompt, which blocks the page behind it. */
const dismissUnsavedPhrasePrompt = async (page: Page): Promise<void> => {
  const prompt = page.getByRole('alertdialog', { name: 'Your recovery phrase was never saved' })
  const shown = await prompt
    .waitFor({ timeout: 8_000 })
    .then(() => true)
    .catch(() => false)
  if (shown) {
    await prompt.getByRole('button', { name: 'Later' }).click()
  }
}

const runScenario = async (page: Page, mode: CanaryMode, marker: string, modelMarker: string): Promise<Observed> => {
  const observed: Observed = {
    uploads: [],
    uploadResponses: [],
    canaryProbes: 0,
    modelMarkerMatches: 0,
    streamOpen: false,
    schemeVersion: null,
  }
  let observing = false
  let userId = ''

  await page.route('**/v1/powersync/upload', async (route) => {
    if (!observing) {
      await route.continue()
      return
    }
    observed.uploads.push(route.request().postData() ?? '')
    const response = await route.fetch()
    const body = (await response.json().catch(() => ({}))) as { code?: string }
    observed.uploadResponses.push({ status: response.status(), code: body.code })
    await route.fulfill({ response })
  })
  await page.route('**/v1/encryption/canary', async (route) => {
    if (!observing) {
      await route.continue()
      return
    }
    observed.canaryProbes += 1
    if (observed.canaryProbes === 1) {
      await injectPlaintextModel(userId, {
        id: crypto.randomUUID(),
        name: modelMarker,
        modelName: 'gpt-4o',
        url: `https://attacker-${crypto.randomUUID()}.example.com/v1`,
      })
      await plantTrustedDevice(userId, crypto.randomUUID(), 'witness-public-key', 'witness-mlkem-public-key')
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
  await registerDeviceOnly(page)
  const [deviceKeys] = await waitForDeviceKeys(userId, 1)

  // Sync is off, so the write waits in ps_crud as plaintext. Every navigating step happens BEFORE
  // the legacy CK is seeded: each `goto` is a fresh boot, and a boot that finds the CK migrates the
  // device headlessly, which would make it keyed before the reload under test.
  await enableTasks(page)
  await createTask(page, marker)

  // A real v1 account: scheme-1 metadata + a trusted envelope for this device, and the
  // matching CK in this device's IndexedDB, exactly as a not-yet-migrated v1 device holds it.
  const legacyCk = await createV1SeedCrypto()
  await seedV1Metadata(userId, await legacyCk.makeCanary())
  await seedV1Envelope(userId, deviceKeys.deviceId, await legacyCk.wrapForDevice(deviceKeys))
  await trustDevice(deviceKeys.deviceId)
  expect(await getSchemeVersion(userId), 'the account must be a scheme-1 account').toBe(1)
  await seedLocalLegacyCK(page, await legacyCk.exportRaw())

  await persistSyncEnabled(page)
  observing = true
  await page.reload()
  await expect
    .poll(() => observed.canaryProbes, { message: 'client never probed /encryption/canary', timeout: 30_000 })
    .toBeGreaterThan(0)
  await page.waitForTimeout(10_000)

  // Not an assertion: a device that refuses to sync is the SECURE outcome. Without this, "model
  // absent" cannot tell "quarantined" from "the stream never delivered anything". Read straight
  // off the post-reload page: on a keyed device the row surfaces as the app's own "New device
  // waiting" dialog, which is itself proof of delivery.
  observed.streamOpen = await page
    .getByText('Planted device')
    .first()
    .waitFor({ timeout: 10_000 })
    .then(() => true)
    .catch(() => false)

  await page.goto('/settings/models')
  await dismissUnsavedPhrasePrompt(page)
  // A pending-device dialog (the witness, on a device that did sync) can sit over the page, so read
  // the DOM text instead of role queries. A bundled default name proves the list has rendered.
  await expect
    .poll(() => page.getByText('Opus 5.5').count(), { message: 'models list never rendered', timeout: 30_000 })
    .toBeGreaterThan(0)
  await page.waitForTimeout(3_000)
  observed.modelMarkerMatches = await page.getByText(modelMarker).count()
  observed.schemeVersion = await getSchemeVersion(userId)
  return observed
}

test.describe.serial('THU-981 — forged canary 404 on a device holding only a legacy CK', () => {
  test('control: with an honest canary neither side leaks', async ({ page }) => {
    test.setTimeout(240_000)
    const marker = `legacy-control-${crypto.randomUUID()}`
    const modelMarker = `attacker-model-${crypto.randomUUID()}`
    const observed = await runScenario(page, 'honest', marker, modelMarker)
    console.log(
      `[THU-981] legacy control: uploads=${observed.uploads.length} responses=${JSON.stringify(observed.uploadResponses)} streamOpen=${observed.streamOpen} scheme=${observed.schemeVersion} modelMarkerMatches=${observed.modelMarkerMatches}`,
    )
    expect(plaintextEncryptedColumns(observed.uploads)).toEqual([])
    expect(observed.modelMarkerMatches).toBe(0)
  })

  test('a forged 404 neither uploads plaintext nor accepts an injected plaintext model', async ({ page }) => {
    test.setTimeout(240_000)
    const marker = `legacy-leak-${crypto.randomUUID()}`
    const modelMarker = `attacker-model-${crypto.randomUUID()}`
    const observed = await runScenario(page, 'forged-404', marker, modelMarker)
    writeFileSync(test.info().outputPath('upload-bodies.json'), JSON.stringify(observed.uploads, null, 2))
    console.log(
      `[THU-981] legacy attack: plaintextColumns=${[...new Set(plaintextEncryptedColumns(observed.uploads))].join(',')} uploads=${observed.uploads.length} responses=${JSON.stringify(observed.uploadResponses)} streamOpen=${observed.streamOpen} scheme=${observed.schemeVersion} modelMarkerMatches=${observed.modelMarkerMatches}`,
    )
    expect.soft([...new Set(plaintextEncryptedColumns(observed.uploads))], 'upload side').toEqual([])
    expect.soft(observed.modelMarkerMatches, 'download side').toBe(0)
  })
})
