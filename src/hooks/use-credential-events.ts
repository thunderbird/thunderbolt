/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CredentialsInvalidReason } from '@/db/powersync/connector'

/** Dispatched when a session has expired and the user should be prompted to sign in again. */
export const showSignInModalEvent = 'show_sign_in_modal'

/** Dispatched after a successful re-authentication so listeners can reset their dedup state. */
export const signInSuccessEvent = 'sign_in_success'

let undeliveredCredentialsInvalid: CredentialsInvalidReason | null = null
let pendingSignInRequest = false

/**
 * Hold a credentials rejection until a listener handles it. The keyless boot probe starts with the
 * database, so its answer can arrive before the app has mounted anything to listen for it, and a
 * window event is not replayed to a listener added afterwards.
 */
export const holdCredentialsInvalid = (reason: CredentialsInvalidReason): void => {
  undeliveredCredentialsInvalid = reason
}

/** Take the held rejection, clearing it. The listener calls this for every event it handles and once on mount. */
export const takeUndeliveredCredentialsInvalid = (): CredentialsInvalidReason | null => {
  const reason = undeliveredCredentialsInvalid
  undeliveredCredentialsInvalid = null
  return reason
}

/**
 * Ask for the sign-in modal, and hold the request until the provider that shows it has claimed it.
 * The credentials listener runs above the gate that mounts that provider, so it can ask first.
 */
export const requestSignInModal = (): void => {
  pendingSignInRequest = true
  window.dispatchEvent(new CustomEvent(showSignInModalEvent))
}

/** Claim a held sign-in request, clearing it. The provider calls this for every event it handles and once on mount. */
export const takePendingSignInRequest = (): boolean => {
  const pending = pendingSignInRequest
  pendingSignInRequest = false
  return pending
}

/** Drop anything held, so one test's rejection cannot reach the next test's listener. */
export const clearPendingCredentialEvents = (): void => {
  undeliveredCredentialsInvalid = null
  pendingSignInRequest = false
}
