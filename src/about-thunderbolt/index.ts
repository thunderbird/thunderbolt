/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { importWhenReachable } from '@/lib/import-when-reachable'

export { aboutThunderboltSkillName, thunderboltDocsUrl, thunderboltIdentity } from './constants'

/**
 * Roughly how many characters the manual has, so the composer can size an `/about-thunderbolt` token without loading
 * it. Approximate on purpose: the manual is `docs/faq.md`, which docs-only changes edit, and the composer only needs an
 * estimate. `build-manual.test.ts` keeps it within 25% of the real length.
 */
export const aboutThunderboltManualLength = 18_000

/**
 * The `about-thunderbolt` skill's manual, from its own chunk so the FAQ stays out of the entry bundle. The import
 * starts only once the app's server answers (Safari never retries a module that failed to load), the promise is cached
 * so React's `use()` can read it across renders, and a failed load is forgotten so the next use retries.
 */
export const loadAboutThunderboltManual = importWhenReachable(
  async () => (await import('./manual')).aboutThunderboltManual,
)
