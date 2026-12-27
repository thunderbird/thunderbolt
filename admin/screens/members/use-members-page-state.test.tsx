/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { partialMatchKey } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import type { Invitation, WaitlistRequest } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { invitationEditId } from './invitation-rules'
import { makeMember } from './member-fixtures'
import { useMembersPageState } from './use-members-page-state'

const ada = makeMember()
const bob = makeMember({ userId: 'user-2', email: 'bob@example.com', name: 'Bob' })

const asking: WaitlistRequest = {
  id: 'w1',
  email: 'asks@example.com',
  status: 'pending',
  createdAt: '2026-11-24T00:00:00.000Z',
}

/** The requests the page made for the waitlist's list. */
const waitlistRequests = (harness: { requests: FakeRequest[] }) =>
  harness.requests.filter((request) => request.method === 'GET' && request.path === 'admin/waitlist')

/** Two pages of members, or the one that matches `q`. */
const backend = ({ method, path, search }: FakeRequest) => {
  if (method === 'DELETE') {
    return path.startsWith('admin/members/') ? { body: {} } : { status: 204 }
  }
  if (path === 'admin/waitlist') {
    return { body: { items: [asking], nextCursor: null } }
  }
  if (method === 'POST' && path === 'admin/waitlist/w1/approve') {
    return { body: { ...asking, status: 'approved' } }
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

  it('flags when the purge left no admin who can sign in without the identity provider', async () => {
    const harness = createAdminTestHarness((request) =>
      request.method === 'DELETE' ? { body: { warning: 'NO_LOCAL_ADMIN' } } : backend(request),
    )
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()
    expect(result.current.noLocalAdmin).toBe(false)

    await act(() => result.current.purge('user-1'))

    expect(result.current.noLocalAdmin).toBe(true)
  })

  it('refetches the waitlist when removing a request fails', async () => {
    const harness = createAdminTestHarness((request) =>
      request.method === 'DELETE' ? { status: 409, body: { code: 'WAITLIST_REQUEST_NOT_PENDING' } } : backend(request),
    )
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()
    act(() => result.current.toggleKind('waitlist', true))
    await flush()

    await act(() => result.current.removeWaitlistRequest('w1').catch(() => {}))
    await flush()

    expect(waitlistRequests(harness)).toHaveLength(2)
  })

  it('removes a waitlist request and refetches the waitlist', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()
    act(() => result.current.toggleKind('waitlist', true))
    await flush()

    await act(() => result.current.removeWaitlistRequest('w1'))
    await flush()

    expect(harness.requests.find((request) => request.method === 'DELETE')?.path).toBe('admin/waitlist/w1')
    expect(waitlistRequests(harness)).toHaveLength(2)
  })

  describe('the kind filter', () => {
    it('shows members, invitations and link reviews by default, and not the waitlist', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      await flush()

      expect(result.current.kinds).toEqual({ review: true, invitation: true, member: true, waitlist: false })
      expect(result.current.isFiltered).toBe(false)
      expect(waitlistRequests(harness)).toHaveLength(0)
      expect(result.current.rows.rows.map((row) => row.kind)).toEqual(['member'])
    })

    it('fetches and lists the waitlist last once it is on, and drops it when it is off again', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      await flush()

      act(() => result.current.toggleKind('waitlist', true))
      await flush()

      expect(result.current.isFiltered).toBe(true)
      expect(waitlistRequests(harness)).toHaveLength(1)
      // The waitlist waits behind the members' unloaded second page.
      expect(result.current.rows.rows.map((row) => row.key)).toEqual(['user-1'])
      act(() => result.current.rows.loadMore())
      await flush()
      expect(result.current.rows.rows.map((row) => row.key)).toEqual(['user-1', 'user-2', 'waitlist:w1'])

      act(() => result.current.toggleKind('waitlist', false))
      await flush()
      expect(result.current.rows.rows.map((row) => row.key)).toEqual(['user-1', 'user-2'])
    })

    it('does not fetch a kind that is off, and shows nothing of it from the cache', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      await flush()
      const before = harness.requests.filter((request) => request.path === 'admin/members').length

      act(() => result.current.toggleKind('member', false))
      await flush()

      expect(result.current.rows.rows).toEqual([])
      expect(harness.requests.filter((request) => request.path === 'admin/members')).toHaveLength(before)
    })

    it('asks before hiding the kind of a panel with unsaved edits', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      await flush()

      act(() => result.current.page.select('user-1'))
      act(() => result.current.page.patch({ dirty: true }))
      act(() => result.current.toggleKind('member', false))

      expect(result.current.kinds.member).toBe(true)
      expect(result.current.page.pendingSelection).toEqual({ id: null, editing: false })
    })

    it('asks before admins only hides the panel of a kind it drops, and not one it keeps', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => result.current.toggleKind('waitlist', true))
      await flush()

      act(() => result.current.page.select('waitlist:w1'))
      await flush()
      act(() => result.current.page.patch({ dirty: true }))
      act(() => result.current.setAdminsOnly(true))

      expect(result.current.adminsOnly).toBe(false)
      expect(result.current.page.pendingSelection).toEqual({ id: null, editing: false })

      act(() => result.current.page.select('user-1'))
      await flush()
      act(() => result.current.page.patch({ dirty: true }))
      act(() => result.current.setAdminsOnly(true))

      expect(result.current.adminsOnly).toBe(true)
    })

    it('asks the server for admins and fetches no other kind while admins only is on', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => result.current.toggleKind('waitlist', true))
      await flush()
      const invitationCalls = harness.requests.filter((request) => request.path === 'admin/invitations').length

      act(() => result.current.setAdminsOnly(true))
      await flush()

      expect(
        harness.requests
          .filter((request) => request.path === 'admin/members')
          .at(-1)
          ?.search.get('role'),
      ).toBe('admin')
      expect(result.current.kinds).toEqual({ review: false, invitation: false, member: true, waitlist: false })
      expect(result.current.rows.rows.map((row) => row.kind)).toEqual(['member'])
      expect(result.current.activeFilterCount).toBe(2)
      expect(harness.requests.filter((request) => request.path === 'admin/invitations')).toHaveLength(invitationCalls)

      act(() => result.current.setAdminsOnly(false))
      await flush()
      expect(result.current.kinds).toEqual({ review: true, invitation: true, member: true, waitlist: true })
      expect(result.current.activeFilterCount).toBe(1)
    })

    it('sends the search to the waitlist list too', async () => {
      const harness = createAdminTestHarness(backend)
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => result.current.toggleKind('waitlist', true))
      await flush()

      act(() => result.current.setSearch(' asks '))
      await flush()
      await flush()

      expect(waitlistRequests(harness).at(-1)?.search.get('q')).toBe('asks')
    })

    it('starts over on a remount', async () => {
      const harness = createAdminTestHarness(backend)
      const first = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => first.result.current.toggleKind('waitlist', true))
      first.unmount()

      const second = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      await flush()

      expect(second.result.current.kinds.waitlist).toBe(false)
    })
  })

  describe('approving a waitlist request', () => {
    const open = async () => {
      const harness = createAdminTestHarness(backend)
      const hook = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => hook.result.current.toggleKind('waitlist', true))
      await flush()
      return { harness, ...hook }
    }

    it('reads a waitlist selection as that request, not as a member', async () => {
      const { result } = await open()

      act(() => result.current.page.select('waitlist:w1'))
      await flush()

      expect(result.current.selectedWaitlistRequest?.id).toBe('w1')
      expect(result.current.selectedMemberId).toBeNull()
    })

    it("drops a request's panel when the waitlist is switched off", async () => {
      const { result } = await open()
      act(() => result.current.page.select('waitlist:w1'))
      expect(result.current.selectedWaitlistRequest?.id).toBe('w1')

      act(() => result.current.toggleKind('waitlist', false))

      expect(result.current.selectedWaitlistRequest).toBeNull()
    })

    it('approves, refreshes the waitlist and the audit log, and closes the open panel and dialog', async () => {
      const { harness, result } = await open()
      act(() => result.current.page.select('waitlist:w1'))
      act(() => result.current.startApproving(asking))
      const invalidated = spyOn(harness.queryClient, 'invalidateQueries')

      await act(() => result.current.approve.mutateAsync('w1'))
      await flush()

      expect(harness.requests.find((request) => request.method === 'POST')?.path).toBe('admin/waitlist/w1/approve')
      expect(waitlistRequests(harness).length).toBeGreaterThan(1)
      expect(invalidated).toHaveBeenCalledWith({ queryKey: adminQueryKeys.auditEvents.all })
      expect(result.current.approving).toBeNull()
      expect(result.current.page.selectedId).toBeNull()
    })

    it('keeps the dialog open and shows the error when the approval fails', async () => {
      const harness = createAdminTestHarness((request) =>
        request.method === 'POST' ? { status: 500, body: { code: 'SOMETHING_NEW' } } : backend(request),
      )
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => result.current.toggleKind('waitlist', true))
      await flush()
      act(() => result.current.startApproving(asking))

      await act(async () => {
        await result.current.approve.mutateAsync('w1').catch(() => {})
      })
      await flush()

      expect(result.current.approving).toEqual(asking)
      expect(result.current.approve.error).not.toBeNull()
    })
  })

  it("refreshes a member's agents when they are blocked or unblocked", async () => {
    const harness = createAdminTestHarness((request) =>
      request.method === 'POST' && request.path.startsWith('admin/members/user-1/') ? { body: ada } : backend(request),
    )
    const invalidated = spyOn(harness.queryClient, 'invalidateQueries')
    // Whether some refresh since the last check covers the member's agents read.
    const refreshedAgents = () => {
      const covered = invalidated.mock.calls.some(([filters]) =>
        partialMatchKey(adminQueryKeys.orgGrants.forMember('user-1'), filters?.queryKey ?? []),
      )
      invalidated.mockClear()
      return covered
    }
    const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
    await flush()
    invalidated.mockClear()

    await act(() => result.current.block.mutateAsync({ userId: 'user-1', reason: '' }))
    expect(refreshedAgents()).toBe(true)
    await act(() => result.current.unblock.mutateAsync('user-1'))
    expect(refreshedAgents()).toBe(true)
  })

  describe('applying an invitation in review', () => {
    const pending = { id: 'i1', email: 'new@example.com' } as Invitation

    it("closes the invitation's panel and confirm when the apply lands", async () => {
      const harness = createAdminTestHarness((request) =>
        request.method === 'POST' ? { status: 204 } : backend(request),
      )
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => result.current.page.select(invitationEditId('i1')))
      act(() => result.current.startApplying(pending))

      await act(async () => result.current.confirmApply(pending))
      await flush()

      expect(result.current.page.selectedId).toBeNull()
      expect(result.current.applying).toBeNull()
    })

    it('leaves a row opened while the apply was in flight open', async () => {
      let release = () => {}
      const gate = new Promise<void>((resolve) => (release = resolve))
      const harness = createAdminTestHarness(async (request) => {
        if (request.method === 'POST') {
          await gate
          return { status: 204 }
        }
        return backend(request)
      })
      const { result } = renderHook(useMembersPageState, { wrapper: harness.wrapper })
      act(() => result.current.page.select(invitationEditId('i1')))
      act(() => result.current.startApplying(pending))
      act(() => result.current.confirmApply(pending))

      act(() => result.current.page.select('waitlist:w1'))
      await act(async () => {
        release()
        await gate
      })
      await flush()

      expect(result.current.page.selectedId).toBe('waitlist:w1')
      expect(result.current.applying).toBeNull()
    })
  })
})
