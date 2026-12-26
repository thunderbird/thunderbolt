/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as platform from '@/lib/platform'
import { revokeMcpAccess } from './revoke-access'

const makeIo = () => {
  const calls: string[] = []
  return {
    calls,
    io: {
      regenerateToken: async () => void calls.push('regenerate'),
      disable: async () => void calls.push('disable'),
    },
  }
}

describe('revokeMcpAccess', () => {
  afterEach(() => mock.restore())

  it('rotates the token, then disables the listener', async () => {
    spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
    const { calls, io } = makeIo()
    await revokeMcpAccess(io)
    expect(calls).toEqual(['regenerate', 'disable'])
  })

  it('still disables when the rotation fails, then surfaces the failure', async () => {
    spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
    const { calls, io } = makeIo()
    const failure = new Error('rotate failed')
    await expect(revokeMcpAccess({ ...io, regenerateToken: () => Promise.reject(failure) })).rejects.toBe(failure)
    expect(calls).toEqual(['disable'])
  })

  it('does nothing outside the desktop app', async () => {
    spyOn(platform, 'isTauriDesktop').mockReturnValue(false)
    const { calls, io } = makeIo()
    await revokeMcpAccess(io)
    expect(calls).toEqual([])
  })
})
