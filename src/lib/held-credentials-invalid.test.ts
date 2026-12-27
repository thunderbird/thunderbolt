/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { clearAuthToken, setAuthToken } from '@/lib/auth-token'
import { clearCachedSession, setCachedSession } from '@/lib/session-cache'
import {
  discardHeldCredentialsInvalid,
  holdCredentialsInvalid,
  takeUndeliveredCredentialsInvalid,
  type CredentialsInvalidReason,
} from './held-credentials-invalid'

const cacheSession = (id: string) => setCachedSession({ session: { id } })

describe('held credentials rejection', () => {
  afterEach(() => {
    discardHeldCredentialsInvalid()
    clearAuthToken()
    clearCachedSession()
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

  it('drops a held rejection when discarded', () => {
    holdCredentialsInvalid('device_revoked')

    discardHeldCredentialsInvalid()

    expect(takeUndeliveredCredentialsInvalid()).toBeNull()
  })

  describe('with a bearer token', () => {
    it('hands over a held rejection while the token it was refused under is still in force', () => {
      setAuthToken('expired-token')
      holdCredentialsInvalid('session_expired')

      expect(takeUndeliveredCredentialsInvalid()).toBe('session_expired')
    })

    const reasons: CredentialsInvalidReason[] = [
      'session_expired',
      'device_revoked',
      'account_deleted',
      'device_id_taken',
      'device_id_required',
      'sync_not_permitted',
    ]

    it.each(reasons)('drops a held %s rejection once another tab has signed in with a new token', (reason) => {
      setAuthToken('refused-token')
      holdCredentialsInvalid(reason)

      setAuthToken('token-from-another-tab')

      expect(takeUndeliveredCredentialsInvalid()).toBeNull()
    })

    it('drops a rejection held with no token once another tab has signed in', () => {
      holdCredentialsInvalid('session_expired')

      setAuthToken('token-from-another-tab')

      expect(takeUndeliveredCredentialsInvalid()).toBeNull()
    })
  })

  describe('with a cookie session and no token', () => {
    it('hands over a held rejection while the session it was refused under is still cached', () => {
      cacheSession('refused-session')
      holdCredentialsInvalid('session_expired')

      expect(takeUndeliveredCredentialsInvalid()).toBe('session_expired')
    })

    it.each<CredentialsInvalidReason>(['session_expired', 'device_revoked', 'account_deleted'])(
      'drops a held %s rejection once another tab has cached a new session',
      (reason) => {
        cacheSession('refused-session')
        holdCredentialsInvalid(reason)

        cacheSession('session-from-another-tab')

        expect(takeUndeliveredCredentialsInvalid()).toBeNull()
      },
    )

    it('drops a rejection held after the 401 cleared the cache once another tab has cached a session', () => {
      holdCredentialsInvalid('session_expired')

      cacheSession('session-from-another-tab')

      expect(takeUndeliveredCredentialsInvalid()).toBeNull()
    })

    it('hands over a held rejection when the cached session has since been cleared', () => {
      cacheSession('refused-session')
      holdCredentialsInvalid('session_expired')

      clearCachedSession()

      expect(takeUndeliveredCredentialsInvalid()).toBe('session_expired')
    })
  })
})
