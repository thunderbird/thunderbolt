/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import { getClock } from '@/testing-library'
import { saveDeviceApprovalReturn, takeDeviceApprovalReturn } from './device-approval-return'

const returnUrl = '/device?user_code=ABCD1234'
const minutes = (count: number) => count * 60 * 1000

describe('device approval return stash', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  // The page saves while it opens sign-in, so a throw here would take the sign-in dialog down with it.
  it('does not throw when storage is full', () => {
    const realStorage = window.localStorage
    const setItem = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    }
    Object.defineProperty(window, 'localStorage', { configurable: true, value: { setItem } })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})

    try {
      expect(() => saveDeviceApprovalReturn(returnUrl)).not.toThrow()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(window, 'localStorage', { configurable: true, value: realStorage })
      warn.mockRestore()
    }
  })

  it('returns a stash saved within the code lifetime, once', () => {
    saveDeviceApprovalReturn(returnUrl)
    getClock().tick(minutes(29))

    expect(takeDeviceApprovalReturn()).toBe(returnUrl)
    expect(takeDeviceApprovalReturn()).toBeNull()
  })

  it('drops a stash older than the code lifetime, so an abandoned sign-in cannot hijack a later landing', () => {
    saveDeviceApprovalReturn(returnUrl)
    getClock().tick(minutes(30))

    expect(takeDeviceApprovalReturn()).toBeNull()
    expect(localStorage.length).toBe(0)
  })

  it('drops a stash saved in the future, since a clock set back hides its real age', () => {
    saveDeviceApprovalReturn(returnUrl)
    getClock().setSystemTime(Date.now() - minutes(24 * 60))

    expect(takeDeviceApprovalReturn()).toBeNull()
  })

  it('drops and clears a stash in the older format, a bare URL with no save time', () => {
    localStorage.setItem('device_approval_return', returnUrl)

    expect(takeDeviceApprovalReturn()).toBeNull()
    expect(localStorage.length).toBe(0)
  })

  it('never returns an off-origin URL', () => {
    saveDeviceApprovalReturn('//evil.example/device')

    expect(takeDeviceApprovalReturn()).toBeNull()
  })
})
