/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AsyncLocalStorage } from 'node:async_hooks'

const scope = new AsyncLocalStorage<{ failed: boolean }>()

/**
 * Run a sign-in code send and report whether it failed, whether the send rejected or Better Auth
 * swallowed a rejection inside it. Better Auth awaits the send inside
 * `runInBackgroundOrAwait`, which logs a rejection and resolves, so the caller of
 * `auth.api.sendVerificationOTP` never sees it; `recordSignInSendFailure` is the way around that.
 */
export const didSignInSendFail = async (send: () => Promise<unknown>): Promise<boolean> => {
  const state = { failed: false }
  try {
    await scope.run(state, send)
  } catch (error) {
    console.error('Sending the sign-in code failed', error)
    return true
  }
  return state.failed
}

/** Mark the send in progress, if one is being watched, as failed. */
export const recordSignInSendFailure = (): void => {
  const state = scope.getStore()
  if (state) {
    state.failed = true
  }
}
