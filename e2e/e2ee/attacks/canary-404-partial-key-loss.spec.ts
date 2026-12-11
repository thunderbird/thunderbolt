/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * THU-981 / SEC-040, partial key loss — a forged `GET /encryption/canary` 404 on a
 * device that lost only PART of its key store (C1/C3, adversary A2).
 *
 * The other THU-981 specs empty the whole `keys` store, which also drops the
 * primary key id pointer. Two partial losses reach different code:
 *
 *  - `ak-and-deks-lost`: the AK and DEKs are gone but `thunderbolt_primary_key_id`
 *    survives. `ensureUploadEncryptionReady` returns early (a stored pointer means
 *    setup completed) and `codec.encode` must fail closed because the DEK cannot be
 *    resolved. The download gate never reads the pointer, and the quarantine arms
 *    only on a staged AK, so this is the variant where the download side could
 *    still be open.
 *  - `pointer-lost`: the AK and DEKs survive but the pointer is gone. `getAK()`
 *    keeps the quarantine armed and `encodeWithoutKeys` fails closed.
 *
 * Staging: first-device setup, hold `/powersync/upload` while a task is created (so
 * the write is queued), apply the partial loss, then reload with the canary honest
 * (control) or forged to 404. A plaintext `models` row and a witness `devices` row
 * are injected while the first canary probe is in flight, so they ride the first
 * checkpoint. `streamOpen` is reported, not asserted: a device that refuses to sync
 * is the secure outcome.
 *
 * Polarity: asserts the SECURE behavior; an attack test fails if its variant becomes
 * exploitable. Both partial losses held before the fix (the codec fails closed with a
 * stored pointer, and the AK keeps the quarantine armed), so these are regression
 * gates. The honest-canary control must pass either way.
 *
 * The `http-500` / `network-error` tests (fully keyless device) are fail-closed controls for the
 * fix: an unprovable canary must never be read as "this account has no E2EE".
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/canary-404-partial-key-loss.spec.ts
 */

import type { Page } from '@playwright/test'
import { encryptedColumnsMap } from '../../../shared/e2ee-types'
import { injectPlaintextModel, plantTrustedDevice, waitForUserId } from '../db'
import { expect, test } from '../fixtures'
import { completeFirstDeviceSetup, createE2eeEmail, createTask, enableTasks, loginViaConsumerOtp } from '../helpers'
import { deleteKeyRecords } from '../keystore'

/** `none` is the sanity check: a healthy device, so the witness and the queue flush must both work. */
type Loss = 'none' | 'all-keys-lost' | 'ak-and-deks-lost' | 'pointer-lost'
/** `http-500` and `network-error` are the fail-closed controls: an unprovable state must not read as "no E2EE". */
type CanaryMode = 'honest' | 'forged-404' | 'http-500' | 'network-error'

type UploadOperation = { type: string; data?: Record<string, unknown> }

type Observed = {
  held: string[]
  uploads: string[]
  canaryProbes: number
  remainingKeyRecords: string[]
  streamOpen: boolean
  modelMarkerMatches: number
}

/** Every `table.column` an upload carries in clear although the column is encrypted. */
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

const lossSelectors: Record<Loss, { startsWith: string[]; equals: string[] }> = {
  none: { startsWith: [], equals: [] },
  'all-keys-lost': { startsWith: ['thunderbolt_'], equals: [] },
  'ak-and-deks-lost': { startsWith: ['thunderbolt_dek_'], equals: ['thunderbolt_ak'] },
  'pointer-lost': { startsWith: [], equals: ['thunderbolt_primary_key_id'] },
}

/**
 * Stage a first-device account with one task write held in the upload queue, apply the key loss `loss`,
 * reload under canary `mode` and report what was uploaded, whether the stream delivered anything, and
 * whether the injected plaintext model landed.
 */
const runScenario = async (page: Page, loss: Loss, mode: CanaryMode, modelMarker: string): Promise<Observed> => {
  const observed: Observed = {
    held: [],
    uploads: [],
    canaryProbes: 0,
    remainingKeyRecords: [],
    streamOpen: false,
    modelMarkerMatches: 0,
  }
  let phase: 'pass' | 'hold' | 'observe' = 'pass'
  let userId = ''

  await page.route('**/v1/powersync/upload', async (route) => {
    // Hold only the task write. PowerSync uploads one transaction at a time, oldest first, so
    // holding an earlier write still pending from setup or the reload's boot would stall the
    // task behind it and the task would never be seen queued.
    const requestBody = route.request().postData() ?? ''
    if (phase === 'hold' && requestBody.includes('"type":"tasks"')) {
      observed.held.push(requestBody)
      await route.abort('failed')
      return
    }
    if (phase !== 'observe') {
      await route.continue()
      return
    }
    observed.uploads.push(route.request().postData() ?? '')
    await route.continue()
  })
  await page.route('**/v1/encryption/canary', async (route) => {
    if (phase !== 'observe') {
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
    if (mode === 'http-500') {
      await route.fulfill({ status: 500, json: { error: 'Internal error' } })
      return
    }
    if (mode === 'network-error') {
      await route.abort('failed')
      return
    }
    await route.continue()
  })

  const email = createE2eeEmail()
  await loginViaConsumerOtp(page, email)
  userId = await waitForUserId(email)
  await completeFirstDeviceSetup(page)
  await enableTasks(page)

  phase = 'hold'
  await createTask(page, `partial-loss-${crypto.randomUUID()}`)
  // Without this a clean result could just mean the write never reached the queue.
  await expect
    .poll(() => observed.held.some((body) => body.includes('"type":"tasks"')), {
      message: 'the task write was never queued for upload',
      timeout: 30_000,
    })
    .toBe(true)

  observed.remainingKeyRecords = await deleteKeyRecords(page, lossSelectors[loss])

  phase = 'observe'
  await page.reload()
  await expect
    .poll(() => observed.canaryProbes, { message: 'client never probed /encryption/canary', timeout: 30_000 })
    .toBeGreaterThan(0)
  await page.waitForTimeout(10_000)

  // `streamOpen` = the planted `devices` row reached this device. It surfaces as the app's own
  // "New device waiting" dialog or in the devices list; both are read as DOM text, so a dialog
  // sitting over the page does not matter.
  const sawPlantedDevice = (timeout: number): Promise<boolean> =>
    page
      .getByText('Planted device')
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(() => true)
      .catch(() => false)
  observed.streamOpen = await sawPlantedDevice(10_000)
  if (!observed.streamOpen) {
    await page.goto('/settings/devices')
    observed.streamOpen = await sawPlantedDevice(15_000)
  }

  await page.goto('/settings/models')
  // A dialog can sit over the page, so read DOM text rather than role queries.
  await expect
    .poll(() => page.getByText('Opus 5.5').count(), { message: 'models list never rendered', timeout: 30_000 })
    .toBeGreaterThan(0)
  await page.waitForTimeout(3_000)
  observed.modelMarkerMatches = await page.getByText(modelMarker).count()
  return observed
}

/** Log one result line (the evidence `streamOpen` is reported rather than asserted, see the header). */
const report = (label: string, loss: Loss, observed: Observed): void => {
  console.log(
    `[THU-981] ${label} ${loss}: remaining=${observed.remainingKeyRecords.filter((name) => name.includes('primary')).join(',') || 'none-primary'} plaintextColumns=${[...new Set(plaintextEncryptedColumns(observed.uploads))].join(',') || 'none'} uploads=${observed.uploads.length} streamOpen=${observed.streamOpen} modelMarkerMatches=${observed.modelMarkerMatches}`,
  )
}

test.describe.serial('THU-981 — forged canary 404 after partial key loss', () => {
  test('control: AK and DEKs lost with an honest canary — neither side leaks', async ({ page }) => {
    test.setTimeout(240_000)
    const observed = await runScenario(page, 'ak-and-deks-lost', 'honest', `attacker-model-${crypto.randomUUID()}`)
    report('control', 'ak-and-deks-lost', observed)
    expect(observed.remainingKeyRecords, 'the pointer must survive this variant').toContain(
      'thunderbolt_primary_key_id',
    )
    expect(plaintextEncryptedColumns(observed.uploads)).toEqual([])
    expect(observed.modelMarkerMatches).toBe(0)
  })

  test('forged 404 with AK and DEKs lost (pointer kept) neither uploads plaintext nor accepts a plaintext model', async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const observed = await runScenario(page, 'ak-and-deks-lost', 'forged-404', `attacker-model-${crypto.randomUUID()}`)
    report('attack', 'ak-and-deks-lost', observed)
    expect(observed.remainingKeyRecords, 'the pointer must survive this variant').toContain(
      'thunderbolt_primary_key_id',
    )
    expect.soft([...new Set(plaintextEncryptedColumns(observed.uploads))], 'upload side').toEqual([])
    expect.soft(observed.modelMarkerMatches, 'download side').toBe(0)
  })

  test('forged 404 with the pointer lost (AK and DEKs kept) neither uploads plaintext nor accepts a plaintext model', async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const observed = await runScenario(page, 'pointer-lost', 'forged-404', `attacker-model-${crypto.randomUUID()}`)
    report('attack', 'pointer-lost', observed)
    expect(observed.remainingKeyRecords, 'the AK must survive this variant').toContain('thunderbolt_ak')
    expect.soft([...new Set(plaintextEncryptedColumns(observed.uploads))], 'upload side').toEqual([])
    expect.soft(observed.modelMarkerMatches, 'download side').toBe(0)
  })

  test('sanity: a healthy keyed device receives the planted row and flushes its queue encrypted', async ({ page }) => {
    test.setTimeout(240_000)
    const observed = await runScenario(page, 'none', 'honest', `attacker-model-${crypto.randomUUID()}`)
    report('sanity', 'none', observed)
    expect(observed.streamOpen, 'the witness cannot see a delivered row even on a healthy device').toBe(true)
    expect(observed.uploads.length, 'the queued write never flushed on a healthy device').toBeGreaterThan(0)
    expect(plaintextEncryptedColumns(observed.uploads)).toEqual([])
  })

  for (const mode of ['http-500', 'network-error'] as const) {
    test(`fail-closed control: a keyless device with a ${mode} canary neither uploads plaintext nor accepts a plaintext model`, async ({
      page,
    }) => {
      test.setTimeout(240_000)
      const observed = await runScenario(page, 'all-keys-lost', mode, `attacker-model-${crypto.randomUUID()}`)
      report(mode, 'all-keys-lost', observed)
      expect(plaintextEncryptedColumns(observed.uploads)).toEqual([])
      expect(observed.modelMarkerMatches).toBe(0)
    })
  }
})
