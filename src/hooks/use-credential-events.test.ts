/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import {
  clearPendingCredentialEvents,
  holdCredentialsInvalid,
  requestSignInModal,
  showSignInModalEvent,
  takePendingSignInRequest,
  takeUndeliveredCredentialsInvalid,
} from './use-credential-events'

describe('held credential events', () => {
  it('hands a held rejection over once', () => {
    holdCredentialsInvalid('session_expired')

    expect(takeUndeliveredCredentialsInvalid()).toBe('session_expired')
    expect(takeUndeliveredCredentialsInvalid()).toBeNull()
  })

  it('keeps the latest of several held rejections', () => {
    holdCredentialsInvalid('sync_not_permitted')
    holdCredentialsInvalid('account_deleted')

    expect(takeUndeliveredCredentialsInvalid()).toBe('account_deleted')
  })

  it('dispatches a sign-in request and holds it until claimed once', () => {
    const heard = mock(() => {})
    window.addEventListener(showSignInModalEvent, heard)

    requestSignInModal()
    window.removeEventListener(showSignInModalEvent, heard)

    expect(heard).toHaveBeenCalledTimes(1)
    expect(takePendingSignInRequest()).toBe(true)
    expect(takePendingSignInRequest()).toBe(false)
  })

  it('drops everything held when cleared', () => {
    holdCredentialsInvalid('device_revoked')
    requestSignInModal()

    clearPendingCredentialEvents()

    expect(takeUndeliveredCredentialsInvalid()).toBeNull()
    expect(takePendingSignInRequest()).toBe(false)
  })
})
