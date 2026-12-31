/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createClient } from '@/lib/http'
import { expect, it } from 'bun:test'
import { getUsageRequestStatus, requestMoreUsage } from './usage-request'

it('reads eligibility and submits a bodyless request for the current member, including duplicate 204s', async () => {
  const calls: Request[] = []
  const client = createClient({
    prefixUrl: 'http://backend.test/v1',
    fetch: async (input) => {
      const request = new Request(input)
      calls.push(request)
      return request.method === 'GET' ? Response.json({ status: 'available' }) : new Response(null, { status: 204 })
    },
  })

  expect(await getUsageRequestStatus(client)).toEqual({ status: 'available' })
  await requestMoreUsage(client)
  await requestMoreUsage(client)
  expect(calls.map((call) => call.method)).toEqual(['GET', 'POST', 'POST'])
  for (const call of calls) {
    expect(call.url).toBe('http://backend.test/v1/org/usage-request')
    expect(call.body).toBeNull()
  }
})
