/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { clearSessionEnded, getSessionEnded, markSessionEnded } from '@/lib/session-ended'
import { signOutAndLeave } from '@/lib/sign-out'
import { createMockAuthClient } from '@/test-utils/auth-client'

describe('signOutAndLeave', () => {
  afterEach(clearSessionEnded)

  it('leaves no session-ended note after a sign-out the user chose', async () => {
    // A boot session check can answer null while the sign-out is in flight and record an expiry.
    const clearLocal = async () => markSessionEnded('ada@example.com')

    expect(await signOutAndLeave(createMockAuthClient(), clearLocal)).toBe(true)

    expect(getSessionEnded()).toBeNull()
  })

  it('keeps the note when the server does not confirm the sign-out', async () => {
    markSessionEnded('ada@example.com')
    const authClient = createMockAuthClient({
      signOut: async () => ({ data: null, error: { message: 'offline', status: 0, statusText: '' } }),
    })

    expect(await signOutAndLeave(authClient, async () => {})).toBe(false)

    expect(getSessionEnded()).toEqual({ reason: 'session_expired', email: 'ada@example.com' })
  })
})
