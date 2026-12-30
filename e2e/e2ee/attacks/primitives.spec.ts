/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Self-test for one adversary context, not an attack: `stolenSessionContext`
 * must hold no key material, or the attack specs that use it would model a
 * stolen device instead of a stolen token.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/primitives.spec.ts
 */

import { expect, test } from '../fixtures'
import { waitForUserId } from '../db'
import {
  completeFirstDeviceSetup,
  createE2eeEmail,
  getEncryptionKeyNames,
  loginViaConsumerOtp,
  stolenSessionContext,
} from '../helpers'

test.describe.serial('stolen session context', () => {
  test('a stolen session holds no key material (the A5 premise)', async ({ browser, page }) => {
    const email = createE2eeEmail()

    await loginViaConsumerOtp(page, email)
    await waitForUserId(email)
    await completeFirstDeviceSetup(page)

    const stolen = await stolenSessionContext(browser, email)
    try {
      const keys = await getEncryptionKeyNames(stolen.page)
      expect(keys).not.toContain('thunderbolt_ak')
      expect(keys).not.toContain('thunderbolt_dek_0')
    } finally {
      await stolen.context.close()
    }
  })
})
