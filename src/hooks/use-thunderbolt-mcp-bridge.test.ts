/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { resolveMcpAccess } from './use-thunderbolt-mcp-bridge'

const base = { cloudUrl: 'https://cloud.example', localMode: false, hasUser: true, syncEnabled: false }

describe('resolveMcpAccess', () => {
  it('is ready for a signed-in user with sync off, without checking sync setup', async () => {
    const needsSyncSetup = mock(async () => true)
    expect(await resolveMcpAccess({ ...base, needsSyncSetup })).toBe('ready')
    expect(needsSyncSetup).not.toHaveBeenCalled()
  })

  it('is signed out when a cloud is configured, local mode is off and there is no user', async () => {
    expect(await resolveMcpAccess({ ...base, hasUser: false, needsSyncSetup: async () => false })).toBe('signed_out')
  })

  it('is ready without a user in local mode or with no cloud URL', async () => {
    const needsSyncSetup = async () => false
    expect(await resolveMcpAccess({ ...base, hasUser: false, localMode: true, needsSyncSetup })).toBe('ready')
    expect(await resolveMcpAccess({ ...base, hasUser: false, cloudUrl: '', needsSyncSetup })).toBe('ready')
  })

  it('is locked when sync is on and setup is still needed', async () => {
    expect(await resolveMcpAccess({ ...base, syncEnabled: true, needsSyncSetup: async () => true })).toBe('locked')
  })

  it('is ready when sync is on and setup is done', async () => {
    expect(await resolveMcpAccess({ ...base, syncEnabled: true, needsSyncSetup: async () => false })).toBe('ready')
  })

  it('reports signed out before locked', async () => {
    expect(
      await resolveMcpAccess({ ...base, hasUser: false, syncEnabled: true, needsSyncSetup: async () => true }),
    ).toBe('signed_out')
  })
})
