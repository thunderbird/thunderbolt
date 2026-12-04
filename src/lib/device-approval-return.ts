/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isSafeRelativePath } from '@/lib/safe-relative-path'

const storageKey = 'device_approval_return'
const savedAtKey = 'device_approval_return_saved_at'

/** The backend's default DEVICE_AUTH_EXPIRES_IN: past it, the stashed code has expired anyway. */
const maxAgeMs = 30 * 60 * 1000

/**
 * Stashes the `/device` approval URL (path + `user_code`) when a visitor starts signing in
 * from the approval page, so a sign-in that finishes elsewhere (an SSO redirect lands on `/`)
 * replays the approval page pre-filled and the user doesn't have to reopen the CLI link.
 *
 * localStorage (not sessionStorage) because the login round-trip may complete in a
 * different tab (a magic link opened from an email client) or survive an app relaunch
 * during desktop SSO — sessionStorage is per-tab and would be wiped. Same rationale as
 * `oauth-state.ts`. The value is consumed once (read-and-clear) by the replay or by the
 * approval page itself, so a stale entry can't accumulate.
 */
export const saveDeviceApprovalReturn = (returnUrl: string): void => {
  localStorage.setItem(storageKey, returnUrl)
  localStorage.setItem(savedAtKey, String(Date.now()))
}

/**
 * Reads and clears the stashed return URL. Returns it only when it is a safe same-origin
 * relative path (single leading `/`), so a poisoned value can never redirect off-origin, and
 * only within the code lifetime, so an abandoned sign-in doesn't hijack a later landing.
 */
export const takeDeviceApprovalReturn = (): string | null => {
  const value = localStorage.getItem(storageKey)
  const age = Date.now() - Number(localStorage.getItem(savedAtKey))
  localStorage.removeItem(storageKey)
  localStorage.removeItem(savedAtKey)
  // A negative age means the clock went back, so the real age is unknown.
  return age >= 0 && age < maxAgeMs && isSafeRelativePath(value) ? value : null
}
