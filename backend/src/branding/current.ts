/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { StoredBranding } from '@shared/admin-api'

let snapshot: StoredBranding | undefined

/**
 * The branding this process last loaded from the database. Emails, the SSO error page and the
 * passkey name read it synchronously, so it is a process-wide snapshot like `getSettings()`.
 */
export const currentBranding = (): StoredBranding | undefined => snapshot

/**
 * Replace the snapshot; `BrandingAssets.refresh` calls this, and tests set it directly.
 *
 * @param branding - The stored branding, or undefined when there is none.
 */
export const setCurrentBranding = (branding: StoredBranding | undefined) => {
  snapshot = branding
}
