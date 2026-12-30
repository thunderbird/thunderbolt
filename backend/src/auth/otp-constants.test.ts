/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { testOtpCooldownMs } from './otp-constants'

describe('testOtpCooldownMs', () => {
  const saved = { nodeEnv: process.env.NODE_ENV, cooldown: process.env.TEST_OTP_COOLDOWN_MS }

  afterEach(() => {
    process.env.NODE_ENV = saved.nodeEnv
    if (saved.cooldown === undefined) {
      delete process.env.TEST_OTP_COOLDOWN_MS
    } else {
      process.env.TEST_OTP_COOLDOWN_MS = saved.cooldown
    }
  })

  it('never shortens the cooldown outside tests', () => {
    process.env.TEST_OTP_COOLDOWN_MS = '0'
    process.env.NODE_ENV = 'production'
    expect(testOtpCooldownMs()).toBeUndefined()
    delete process.env.NODE_ENV
    expect(testOtpCooldownMs()).toBeUndefined()
  })

  it('reads TEST_OTP_COOLDOWN_MS when NODE_ENV is test, including a value of 0', () => {
    process.env.NODE_ENV = 'test'
    process.env.TEST_OTP_COOLDOWN_MS = '0'
    expect(testOtpCooldownMs()).toBe(0)
  })
})
