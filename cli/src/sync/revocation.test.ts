/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAuthConfig, storeAuthConfig } from '../auth/token-store.ts'
import { keyStorePath } from '../paths.ts'
import { createDeviceKeys } from './device-keys.ts'
import type { AccountFetch, CliAuth } from '../provider-runtime/types.ts'
import { forgetDeviceIfRevoked, forgetRevokedDevice, isDeviceRevoked } from './revocation.ts'

const answering =
  (response: () => Response): AccountFetch =>
  async () =>
    response()

describe('isDeviceRevoked', () => {
  it('asks the session check with only the device id and reads 403 DEVICE_DISCONNECTED as revoked', async () => {
    const requests: Request[] = []
    const fetchFn: AccountFetch = async (input, init) => {
      requests.push(new Request(String(input), init))
      return Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 })
    }

    expect(await isDeviceRevoked('https://api.test/v1', 'cli-1', fetchFn)).toBe(true)
    expect(requests[0]?.url).toBe('https://api.test/v1/api/auth/get-session')
    expect(requests[0]?.headers.get('x-device-id')).toBe('cli-1')
    expect(requests[0]?.headers.get('authorization')).toBeNull()
  })

  it.each([
    ['a 401', () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 })],
    ['a 200', () => Response.json({ user: null })],
    ['a 403 with another code', () => Response.json({ code: 'ORIGIN_NOT_ALLOWED' }, { status: 403 })],
    ['a 403 that is not JSON', () => new Response('<html>blocked</html>', { status: 403 })],
    ['a 500', () => new Response(null, { status: 500 })],
  ] as const)('reads %s as not revoked', async (_case, response) => {
    expect(await isDeviceRevoked('https://api.test/v1', 'cli-1', answering(response))).toBe(false)
  })

  it('reads a failed probe as not revoked', async () => {
    const fetchFn: AccountFetch = async () => {
      throw new TypeError('offline')
    }

    expect(await isDeviceRevoked('https://api.test/v1', 'cli-1', fetchFn)).toBe(false)
  })
})

describe('forgetRevokedDevice', () => {
  const previousHome = process.env.THUNDERBOLT_HOME
  let home: string
  const auth = (deviceId: `cli-${string}`): CliAuth => ({
    version: 2,
    backendUrl: 'https://api.test/v1',
    deviceId,
    userCacheSecret: '00'.repeat(32),
    registration: 'registered',
    bearer: 'signed.jwt',
  })

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'tb-revocation-'))
    process.env.THUNDERBOLT_HOME = home
    await createDeviceKeys().keys.storePrimaryKeyId('0')
  })

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.THUNDERBOLT_HOME
    else process.env.THUNDERBOLT_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })

  it('deletes the keys and the sign-in of the revoked device', async () => {
    await storeAuthConfig(auth('cli-00000000-0000-4000-8000-000000000001'))

    await forgetRevokedDevice('cli-00000000-0000-4000-8000-000000000001')

    expect(existsSync(keyStorePath())).toBe(false)
    expect(await loadAuthConfig()).toBeNull()
  })

  it('leaves a newer login and its keys alone', async () => {
    await storeAuthConfig(auth('cli-00000000-0000-4000-8000-000000000002'))

    await forgetRevokedDevice('cli-00000000-0000-4000-8000-000000000001')

    expect(existsSync(keyStorePath())).toBe(true)
    expect((await loadAuthConfig())?.deviceId).toBe('cli-00000000-0000-4000-8000-000000000002')
  })

  it('wipes after an inference rejection only when the app confirms the revocation', async () => {
    const id = 'cli-00000000-0000-4000-8000-000000000001'
    await storeAuthConfig(auth(id))
    const identity = { backendUrl: 'https://api.test/v1', deviceId: id } as const
    const unauthenticated = answering(() => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 }))

    expect(await forgetDeviceIfRevoked(identity, unauthenticated)).toBe(false)
    expect(existsSync(keyStorePath())).toBe(true)

    const revoked = answering(() => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 }))
    expect(await forgetDeviceIfRevoked(identity, revoked)).toBe(true)
    expect(existsSync(keyStorePath())).toBe(false)
    expect(await loadAuthConfig()).toBeNull()
  })
})
