/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createClient } from '@/lib/http'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { useMemberUsage } from './use-member-usage'

const usage = {
  monthToDateNanoUsd: '924000000',
  turns: 3,
  limitCents: 20000,
  bySource: [{ name: 'Research', costNanoUsd: '924000000' }],
  resetsAt: '2027-01-01T00:00:00.000Z',
}

const clientFor = (respond: () => Response) =>
  createClient({
    prefixUrl: 'http://backend.test',
    // The providers make other backend calls of their own; only the usage endpoint is under test.
    fetch: async (input) => (new Request(input).url.endsWith('/org/usage') ? respond() : Response.json({})),
  })

const member = (id: string) => ({ user: { id, email: `${id}@example.test` } })

const render = async (respond: () => Response, enabled = true) => {
  const view = renderHook(() => useMemberUsage(enabled), {
    wrapper: createTestProvider({
      httpClient: clientFor(respond),
      authClient: createMockAuthClient({ session: member('user-1') }),
    }),
  })
  await act(async () => getClock().tickAsync(50))
  return view
}

describe('useMemberUsage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('returns the usage the endpoint reports', async () => {
    const { result } = await render(() => Response.json({ usage }))
    expect(result.current).toEqual(usage)
  })

  it('returns null when the endpoint hides usage', async () => {
    let calls = 0
    const { result } = await render(() => {
      calls += 1
      return Response.json({ usage: null })
    })
    expect(calls).toBe(1)
    expect(result.current).toBeNull()
  })

  it('returns null on a 404', async () => {
    let calls = 0
    const { result } = await render(() => {
      calls += 1
      return new Response(null, { status: 404 })
    })
    expect(calls).toBe(1)
    expect(result.current).toBeNull()
  })

  it('does not fetch when disabled', async () => {
    let calls = 0
    const { result } = await render(() => {
      calls += 1
      return Response.json({ usage })
    }, false)
    expect(calls).toBe(0)
    expect(result.current).toBeNull()
  })

  it('drops the previous member usage when another member signs in', async () => {
    let current = member('user-1')
    let body: unknown = { usage }
    const auth = createMockAuthClient({ session: current })
    const authClient = { ...auth, useSession: () => ({ data: current }) } as unknown as typeof auth
    const view = renderHook(() => useMemberUsage(true), {
      wrapper: createTestProvider({ httpClient: clientFor(() => Response.json(body)), authClient }),
    })
    await act(async () => getClock().tickAsync(50))
    expect(view.result.current).toEqual(usage)

    current = member('user-2')
    body = { usage: null }
    view.rerender()
    expect(view.result.current).toBeNull()
    await act(async () => getClock().tickAsync(50))
    expect(view.result.current).toBeNull()
  })
})
