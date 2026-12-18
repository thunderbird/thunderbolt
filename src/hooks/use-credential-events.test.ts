/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { clearAuthToken, setAuthToken } from '@/lib/auth-token'
import {
  clearPendingCredentialEvents,
  holdCredentialsInvalid,
  takeUndeliveredCredentialsInvalid,
} from './use-credential-events'

describe('held credential events', () => {
  afterEach(() => {
    clearPendingCredentialEvents()
    clearAuthToken()
  })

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

  it('drops a held rejection when cleared', () => {
    holdCredentialsInvalid('device_revoked')

    clearPendingCredentialEvents()

    expect(takeUndeliveredCredentialsInvalid()).toBeNull()
  })

  it('hands over a held session rejection while the token it was refused under is still in force', () => {
    setAuthToken('expired-token')
    holdCredentialsInvalid('session_expired')

    expect(takeUndeliveredCredentialsInvalid()).toBe('session_expired')
  })

  it('drops a held session rejection once another tab has signed in with a new token', () => {
    setAuthToken('expired-token')
    holdCredentialsInvalid('session_expired')

    setAuthToken('token-from-another-tab')

    expect(takeUndeliveredCredentialsInvalid()).toBeNull()
  })

  it('still hands over a held rejection that is not about the session after the token changed', () => {
    setAuthToken('old-token')
    holdCredentialsInvalid('device_revoked')

    setAuthToken('new-token')

    expect(takeUndeliveredCredentialsInvalid()).toBe('device_revoked')
  })
})
