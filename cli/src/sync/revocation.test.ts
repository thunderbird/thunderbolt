/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { AccountFetch } from '../provider-runtime/types.ts'
import { isDeviceRevoked } from './revocation.ts'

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
