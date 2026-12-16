/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  clearPendingCredentialEvents,
  holdCredentialsInvalid,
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

  it('drops a held rejection when cleared', () => {
    holdCredentialsInvalid('device_revoked')

    clearPendingCredentialEvents()

    expect(takeUndeliveredCredentialsInvalid()).toBeNull()
  })
})
