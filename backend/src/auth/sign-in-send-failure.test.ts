/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, spyOn } from 'bun:test'
import { didSignInSendFail, recordSignInSendFailure } from './sign-in-send-failure'

describe('didSignInSendFail', () => {
  it('reports a rejected send and logs why', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const failure = new Error('smtp down')

    expect(await didSignInSendFail(() => Promise.reject(failure))).toBe(true)

    expect(logged).toHaveBeenCalledWith('Sending the sign-in code failed', failure)
    logged.mockRestore()
  })

  it('reports a failure Better Auth swallowed, and a clean send as not failed', async () => {
    expect(await didSignInSendFail(async () => recordSignInSendFailure())).toBe(true)
    expect(await didSignInSendFail(async () => {})).toBe(false)
  })
})
