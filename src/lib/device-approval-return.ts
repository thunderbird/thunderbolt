/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isSafeRelativePath } from '@/lib/safe-relative-path'
import { z } from 'zod'

const storageKey = 'device_approval_return'

/**
 * A fixed client-side cap of 30 minutes, the backend's default `DEVICE_AUTH_EXPIRES_IN`.
 * The client does not read the server's setting, so a server with a different lifetime
 * can drop a stash whose code still works, or replay one whose code has expired.
 */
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
export const saveDeviceApprovalReturn = (url: string): void => {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ url, savedAt: Date.now() }))
  } catch (error) {
    // Best effort: a lost stash only costs the trip back to /device, a throw would break the sign-in that is opening.
    console.warn('Could not save the CLI approval return URL', error)
  }
}

const stashSchema = z.object({ url: z.string(), savedAt: z.number() })

/** Null when the stash is missing or isn't the `{ url, savedAt }` that `saveDeviceApprovalReturn` writes. */
const readStash = (): z.infer<typeof stashSchema> | null => {
  try {
    return stashSchema.safeParse(JSON.parse(localStorage.getItem(storageKey) ?? 'null')).data ?? null
  } catch {
    return null
  }
}

/**
 * Reads and clears the stashed return URL. Returns it only when it is a safe same-origin
 * relative path (single leading `/`), so a poisoned value can never redirect off-origin, and
 * only within the code lifetime, so an abandoned sign-in doesn't hijack a later landing.
 */
export const takeDeviceApprovalReturn = (): string | null => {
  const stash = readStash()
  localStorage.removeItem(storageKey)
  if (!stash) {
    return null
  }
  const age = Date.now() - stash.savedAt
  // A negative age means the clock went back, so the real age is unknown.
  return age >= 0 && age < maxAgeMs && isSafeRelativePath(stash.url) ? stash.url : null
}
