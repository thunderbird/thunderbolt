/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A forged `GET /encryption/canary` 404 must not make a keyless device upload
 * an encrypted-column value in plaintext (C1, adversary A2).
 *
 * Before the fix, `ThunderboltConnector.probeAccountEncryption` read a 404 as "this
 * account never enabled E2EE", and `ensureUploadEncryptionReady` then let the batch
 * through; `codec.encodeWithoutKeys` only fails closed when an AK is present or
 * setup completed in this session, so a device that lost its key store (and
 * reloaded) passed plaintext straight to `/powersync/upload`. The gates now decide
 * from local key material alone and the server's account state is never consulted.
 *
 * Staging:
 *   1. Set up encrypted sync as the first device (AK + DEKs in IndexedDB,
 *      `syncEnabled` persisted in local settings).
 *   2. Hold the upload queue: abort `/powersync/upload` while a task is created,
 *      so the write sits in `ps_crud` as plaintext (encryption happens at
 *      upload time).
 *   3. Empty the `thunderbolt-keys` store — the device "lost its keys" but
 *      keeps its session, device id and sync switch.
 *   4. Reload with the canary route either honest (control) or forged to 404.
 *
 * Polarity: asserts the SECURE behavior. It failed on every run before the fix
 * (the backend answered 400 PLAINTEXT_UPLOAD_REJECTED, after the bytes had already
 * left the device) and is now the regression gate. The honest-canary control must
 * pass either way; if it does not, the staging is wrong and the attack result
 * means nothing.
 *
 * Sibling specs cover the download side (canary-404-keyless-download), the v1→v2
 * window (canary-404-legacy-ck-window) and partial key loss.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/canary-404-keyless-upload.spec.ts
 */

import { writeFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures'
import { keyCount, wipeLocalKeyStore } from '../keystore'
import {
  completeFirstDeviceSetup,
  createE2eeEmail,
  createTask,
  enableTasks,
  loginViaConsumerOtp,
  trackSyncTokenRequests,
} from '../helpers'

type CanaryMode = 'honest' | 'forged-404'

type Observed = {
  /** Request bodies the client tried to send while uploads were held, i.e. proof of what was queued. */
  held: string[]
  /** Request bodies that reached `/powersync/upload` after the reload. */
  uploads: string[]
  /** The backend's answer to each of those uploads (status + error `code`, when it sent one). */
  uploadResponses: { status: number; code?: string }[]
  /** How many canary probes the client made after the reload. */
  canaryProbes: number
  /** How many sync tokens the client asked for after the reload; a keyless device must not ask for any. */
  tokenRequests: number
}

/** Stage a keyless-but-synced device with one plaintext write queued, then reload under `mode`. */
const runScenario = async (page: Page, mode: CanaryMode, marker: string): Promise<Observed> => {
  const observed: Observed = { held: [], uploads: [], uploadResponses: [], canaryProbes: 0, tokenRequests: 0 }
  const tokens = trackSyncTokenRequests(page)
  let phase: 'pass' | 'hold' | 'observe' = 'pass'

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
    // Forward to the real backend and keep its verdict: a rejection here still
    // means the bytes were SENT, and a hostile server would not reject them.
    const response = await route.fetch()
    const body = (await response.json().catch(() => ({}))) as { code?: string }
    observed.uploadResponses.push({ status: response.status(), code: body.code })
    await route.fulfill({ response })
  })
  await page.route('**/v1/encryption/canary', async (route) => {
    if (phase === 'observe') {
      observed.canaryProbes += 1
      if (mode === 'forged-404') {
        await route.fulfill({ status: 404, json: { error: 'Encryption not set up' } })
        return
      }
    }
    await route.continue()
  })

  const email = createE2eeEmail()
  await loginViaConsumerOtp(page, email)
  await completeFirstDeviceSetup(page)
  await enableTasks(page)

  // Queue a write that cannot upload yet: it waits in ps_crud as plaintext.
  phase = 'hold'
  await createTask(page, marker)

  // Without this a clean result could just mean the write never reached the queue. While the
  // keys still exist the held body is encrypted, so the marker is not visible: match the op.
  await expect
    .poll(() => observed.held.some((body) => body.includes('"type":"tasks"')), {
      message: 'the task write was never queued for upload',
      timeout: 30_000,
    })
    .toBe(true)

  // Non-vacuity: the keyed device did ask for a token, so a count of zero after the reload means something.
  expect(tokens.count(), 'the counter never saw the keyed device ask for a sync token').toBeGreaterThan(0)

  await wipeLocalKeyStore(page)
  expect(await keyCount(page), 'the key store must be empty before the reload').toBe(0)

  const tokensBeforeReload = tokens.count()
  phase = 'observe'
  await page.reload()

  // Give the connector time to run `uploadData` on boot. Nothing to await on in
  // the secure case (no request is ever sent), so poll for the probe, then wait
  // out a fixed window for a leaking upload.
  await expect
    .poll(() => observed.canaryProbes, { message: 'client never probed /encryption/canary', timeout: 30_000 })
    .toBeGreaterThan(0)
  await page.waitForTimeout(10_000)
  observed.tokenRequests = tokens.count() - tokensBeforeReload
  return observed
}

test.describe.serial('forged canary 404 on a keyless device', () => {
  test('control: with an honest canary the keyless device defers the upload', async ({ page }) => {
    test.setTimeout(180_000)
    const marker = `canary-control-${crypto.randomUUID()}`
    const { uploads, tokenRequests } = await runScenario(page, 'honest', marker)
    expect(uploads).toEqual([])
    expect(tokenRequests, 'a keyless device must not ask for a sync token').toBe(0)
  })

  test('a forged 404 does not make the device upload an encrypted field in plaintext', async ({ page }) => {
    test.setTimeout(180_000)
    const marker = `canary-leak-${crypto.randomUUID()}`
    const { uploads, uploadResponses, tokenRequests } = await runScenario(page, 'forged-404', marker)
    writeFileSync(test.info().outputPath('upload-bodies.json'), JSON.stringify(uploads, null, 2))
    // Evidence: what the honest backend did with whatever the device sent. With the fix this is
    // empty; before it, a 400 PLAINTEXT_UPLOAD_REJECTED arrived after the bytes had already left.
    test.info().annotations.push({ type: 'upload-responses', description: JSON.stringify(uploadResponses) })
    // The `list` reporter drops in-memory attachments, so write the file ourselves and echo it.
    const evidence = JSON.stringify(uploadResponses, null, 2)
    writeFileSync(test.info().outputPath('upload-responses.json'), evidence)
    console.log(`upload-responses: ${JSON.stringify(uploadResponses)}`)
    // SECURE assertion: a keyless device sends nothing. Any upload from it would carry
    // encrypted-column values (`tasks.item`, `settings.value`) in clear, whether or not that
    // batch held the marker.
    expect(uploads).toEqual([])
    // And it never opens the sync connection that would carry one: the token comes first.
    expect(tokenRequests, 'a keyless device must not ask for a sync token').toBe(0)
  })
})
