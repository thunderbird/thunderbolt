/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { sessionRejectedCode } from '../../../shared/session-rejected.ts'
import { isSessionRejection } from './session-rejection.ts'

describe('isSessionRejection', () => {
  test('recognizes the backend auth gate and leaves the body readable', async () => {
    const response = Response.json({ code: sessionRejectedCode }, { status: 401 })

    expect(await isSessionRejection(response)).toBe(true)
    expect(await response.json()).toEqual({ code: sessionRejectedCode })
  })

  test.each([
    ['a relayed provider 401', 401, JSON.stringify({ success: false, data: null, error: 'Unauthorized' })],
    ['a provider error body', 401, JSON.stringify({ error: { message: 'invalid x-api-key' } })],
    ['an empty 401', 401, null],
    ['an HTML 401', 401, '<html>Unauthorized</html>'],
    ['a JSON null 401', 401, 'null'],
    ['the origin check', 403, JSON.stringify({ code: 'ORIGIN_NOT_ALLOWED' })],
    ['an edge proxy 403', 403, '<html>Forbidden</html>'],
    ['the code on another status', 403, JSON.stringify({ code: sessionRejectedCode })],
  ] as const)('ignores %s', async (_case, status, body) => {
    expect(await isSessionRejection(new Response(body, { status }))).toBe(false)
  })
})
