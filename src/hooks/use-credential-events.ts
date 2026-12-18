/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CredentialsInvalidReason } from '@/db/powersync/connector'
import { getAuthToken } from '@/lib/auth-token'

/** Dispatched when a session has expired and the user should be prompted to sign in again. */
export const showSignInModalEvent = 'show_sign_in_modal'

/** Dispatched after a successful re-authentication so listeners can reset their dedup state. */
export const signInSuccessEvent = 'sign_in_success'

type HeldCredentialsInvalid = { reason: CredentialsInvalidReason; token: string | null }

let undeliveredCredentialsInvalid: HeldCredentialsInvalid | null = null

/**
 * Hold a credentials rejection until a listener handles it. The keyless boot probe starts with the
 * database, so its answer can arrive before the app has mounted anything to listen for it, and a
 * window event is not replayed to a listener added afterwards.
 *
 * Remembers the token in force: both callers report a rejection only for a request that still
 * carries the current token, so it is the one the server just refused.
 */
export const holdCredentialsInvalid = (reason: CredentialsInvalidReason): void => {
  undeliveredCredentialsInvalid = { reason, token: getAuthToken() }
}

/**
 * Take the held rejection, clearing it. The listener calls this for every event it handles and once on mount.
 *
 * An expired session is dropped when another tab has since signed in: the token is shared across
 * tabs, so replaying the rejection would clear the new sign-in everywhere.
 */
export const takeUndeliveredCredentialsInvalid = (): CredentialsInvalidReason | null => {
  const held = undeliveredCredentialsInvalid
  undeliveredCredentialsInvalid = null
  if (!held || (held.reason === 'session_expired' && held.token !== getAuthToken())) {
    return null
  }
  return held.reason
}

/** Drop a held rejection, so one test's rejection cannot reach the next test's listener. */
export const clearPendingCredentialEvents = (): void => {
  undeliveredCredentialsInvalid = null
}
