/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Locator } from '@playwright/test'

type WaitOptions = Parameters<Locator['waitFor']>[0]

/**
 * Wait for a locator to reach a state, reporting whether it did instead of throwing.
 * The harness uses it where a screen may legitimately be absent (an optional dialog, a skipped step).
 */
export const reached = async (locator: Locator, options: WaitOptions): Promise<boolean> => {
  try {
    await locator.waitFor(options)
    return true
  } catch {
    return false
  }
}
