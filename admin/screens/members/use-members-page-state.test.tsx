/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { makeMember } from './member-fixtures'
import { useMembersPageState } from './use-members-page-state'

const ada = makeMember()
const bob = makeMember({ userId: 'user-2', email: 'bob@example.com', name: 'Bob' })

/** Two pages of members, or the one that matches `q`. */
const backend = ({ method, path, search }: FakeRequest) => {
  if (method === 'DELETE') {
    return { status: 204 }
  }
  if (path !== 'admin/members') {
    return { status: 404, body: { code: 'MEMBER_NOT_FOUND' } }
  }
  if (search.get('q')) {
    return { body: { items: [bob], nextCursor: null } }
  }
  return search.get('cursor')
    ? { body: { items: [bob], nextCursor: null } }
    : { body: { items: [ada], nextCursor: 'ada@example.com' } }
}

describe('useMembersPageState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('lists members, invitations and link reviews 50 at a time, and loads more by cursor', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()

    expect(result.current.list.items.map((member) => member.userId)).toEqual(['user-1'])
    const limitOf = (path: string) => harness.requests.find((request) => request.path === path)?.search.get('limit')
    expect(limitOf('admin/members')).toBe('50')
    expect(limitOf('admin/invitations')).toBe('50')
    expect(limitOf('admin/link-reviews')).toBe('50')
    act(() => result.current.list.loadMore())
    await flush()

    expect(result.current.list.items.map((member) => member.userId)).toEqual(['user-1', 'user-2'])
    const cursors = harness.requests
      .filter((request) => request.path === 'admin/members')
      .map((r) => r.search.get('cursor'))
    expect(cursors).toEqual([null, 'ada@example.com'])
  })

  it('searches on the server, trimming the query', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()

    act(() => result.current.setSearch('  bob '))
    // The search waits out its debounce, then fetches.
    await flush()
    await flush()

    expect(harness.requests.at(-1)?.search.get('q')).toBe('bob')
    expect(result.current.list.items.map((member) => member.userId)).toEqual(['user-2'])
  })

  it('flags when no admin can sign in without the identity provider', async () => {
    const harness = createAdminTestHarness((request) =>
      request.path === 'admin/break-glass'
        ? { body: { allAdminsIdpManaged: true, adminCount: 2, localAdminCount: 0 } }
        : backend(request),
    )
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()

    expect(result.current.noLocalAdmin).toBe(true)
  })

  it('purges a member and refetches the list', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()

    await act(() => result.current.purge('user-1'))
    await flush()

    expect(harness.requests.find((request) => request.method === 'DELETE')?.path).toBe('admin/members/user-1')
    expect(harness.requests.filter((request) => request.path === 'admin/members')).toHaveLength(2)
  })
})
