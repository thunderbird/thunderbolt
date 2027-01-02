/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { onlineManager } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { usageLimitBulkMaxMembers } from '@shared/usage-limits'
import { adminQueryKeys } from '../../api/query-keys'
import { getClock } from '@/testing-library'
import { searchDebounceMs } from '../../api/search-debounce'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { makeMember } from '../members/member-fixtures'
import { useMemberLimitsDialogState } from './use-member-limits-dialog-state'

const ada = makeMember()
const bob = makeMember({ userId: 'user-2', email: 'bob@example.com', name: '' })

/** Members Ada and Bob, a 204 for every bulk save, and `extra` members after them. */
const backend =
  (extra = [] as ReturnType<typeof makeMember>[]) =>
  ({ method, path }: FakeRequest): FakeReply =>
    method === 'PUT' && path === 'admin/usage-limits/members'
      ? { status: 204 }
      : { body: { items: [ada, bob, ...extra], nextCursor: null } }

const carol = makeMember({ userId: 'user-3', email: 'carol@example.com', name: 'Carol' })

/**
 * Ada and Bob on the first page of any search and Carol on the second, a 204 for every bulk save.
 * `beforePageTwo` can hold the second page back.
 */
const pagedBackend =
  (beforePageTwo: () => Promise<void> = async () => {}) =>
  async ({ method, path, search }: FakeRequest): Promise<FakeReply> => {
    if (method === 'PUT' && path === 'admin/usage-limits/members') {
      return { status: 204 }
    }
    if (search.get('cursor') === 'page-2') {
      await beforePageTwo()
      return { body: { items: [carol], nextCursor: null } }
    }
    return { body: { items: [ada, bob], nextCursor: 'page-2' } }
  }

const memberLists = (requests: FakeRequest[]) => requests.filter((request) => request.path === 'admin/members')

const renderState = (respond: (request: FakeRequest) => FakeReply | Promise<FakeReply> = backend()) => {
  const harness = createAdminTestHarness(respond)
  const onSaved = mock()
  const rendered = renderHook(() => useMemberLimitsDialogState({ onSaved }), { wrapper: harness.wrapper })
  return { harness, onSaved, ...rendered }
}

const saves = (requests: FakeRequest[]) => requests.filter((request) => request.method === 'PUT')

describe('useMemberLimitsDialogState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('searches members on the server', async () => {
    const { harness, result } = renderState()
    await flush()
    act(() => result.current.setSearch(' ada '))
    await flush()

    expect(harness.requests.at(-1)).toMatchObject({ path: 'admin/members' })
    expect(harness.requests.at(-1)?.search.get('q')).toBe('ada')
  })

  it('picks and unpicks members, labelled by name or else by email', async () => {
    const { result } = renderState()
    await flush()
    act(() => result.current.toggleMember('user-1'))
    act(() => result.current.toggleMember('user-2'))
    expect(result.current.picked).toEqual([
      { userId: 'user-1', label: 'Ada Lovelace', detail: 'ada@example.com' },
      { userId: 'user-2', label: 'bob@example.com', detail: undefined },
    ])

    act(() => result.current.toggleMember('user-1'))
    expect(result.current.picked.map((member) => member.userId)).toEqual(['user-2'])
  })

  it('does not pick from the previous results while the input is ahead of the debounce', async () => {
    const { result } = renderState()
    await flush()
    act(() => result.current.setSearch('bob'))
    expect(result.current.isSearching).toBe(true)
    act(() => result.current.toggleMember('user-1'))
    expect(result.current.picked).toEqual([])

    await flush()
    await flush()
    expect(result.current.isSearching).toBe(false)
    act(() => result.current.toggleMember('user-2'))
    expect(result.current.picked.map((member) => member.userId)).toEqual(['user-2'])
  })

  it('does not pick from placeholder results while the new search loads', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { result } = renderState(async (request) => {
      if (request.search.get('q') === 'bob') {
        await gate
      }
      return backend()(request)
    })
    await flush()
    act(() => result.current.setSearch('bob'))
    await act(() => getClock().tickAsync(searchDebounceMs))
    act(() => result.current.toggleMember('user-1'))
    expect(result.current.picked).toEqual([])

    release()
    await flush()
    act(() => result.current.toggleMember('user-2'))
    expect(result.current.picked.map((member) => member.userId)).toEqual(['user-2'])
  })

  it('does not pick from placeholder results while the new search is paused offline', async () => {
    const { result } = renderState()
    await flush()
    onlineManager.setOnline(false)
    try {
      act(() => result.current.setSearch('bob'))
      await flush()
      expect(result.current.isSearching).toBe(true)
      act(() => result.current.toggleMember('user-1'))
      expect(result.current.picked).toEqual([])
    } finally {
      onlineManager.setOnline(true)
    }

    await flush()
    expect(result.current.isSearching).toBe(false)
    act(() => result.current.toggleMember('user-2'))
    expect(result.current.picked.map((member) => member.userId)).toEqual(['user-2'])
  })

  it('offers a pick exactly when it would be honoured, through the debounce and the fetch', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { result } = renderState(async (request) => {
      if (request.search.get('q') === 'bob') {
        await gate
      }
      return backend()(request)
    })
    /** Toggle Bob and report whether he ended up picked, then put the draft back. */
    const bobPicks = () => {
      act(() => result.current.toggleMember('user-2'))
      const picked = result.current.picked.some((member) => member.userId === 'user-2')
      if (picked) {
        act(() => result.current.toggleMember('user-2'))
      }
      return picked
    }
    await flush()
    expect(result.current.canPick).toBe(true)
    expect(bobPicks()).toBe(true)

    act(() => result.current.setSearch('bob'))
    expect(result.current.canPick).toBe(false)
    expect(bobPicks()).toBe(false)

    await act(() => getClock().tickAsync(searchDebounceMs))
    expect(result.current.canPick).toBe(false)
    expect(bobPicks()).toBe(false)

    release()
    await flush()
    expect(result.current.canPick).toBe(true)
    expect(bobPicks()).toBe(true)
  })

  it('stops picking at the bulk cap', async () => {
    const extra = Array.from({ length: usageLimitBulkMaxMembers - 1 }, (_, index) =>
      makeMember({ userId: `extra-${index}`, email: `extra-${index}@example.com` }),
    )
    const { result } = renderState(backend(extra))
    await flush()
    for (const member of [ada, ...extra]) {
      act(() => result.current.toggleMember(member.userId))
    }
    expect(result.current).toMatchObject({ isFull: true, canPick: false })

    act(() => result.current.toggleMember('user-2'))
    expect(result.current.picked).toHaveLength(usageLimitBulkMaxMembers)
  })

  it('loads the next page of the same search, whose members can be picked and saved', async () => {
    const { harness, result } = renderState(pagedBackend())
    await flush()
    act(() => result.current.setSearch('a'))
    await flush()
    await flush()
    expect(result.current.hasMore).toBe(true)

    act(() => result.current.loadMore())
    await flush()
    const next = memberLists(harness.requests).at(-1)
    expect([next?.search.get('cursor'), next?.search.get('q')]).toEqual(['page-2', 'a'])
    expect(result.current.matches.map((member) => member.userId)).toEqual(['user-1', 'user-2', 'user-3'])
    expect(result.current.hasMore).toBe(false)

    act(() => result.current.toggleMember('user-3'))
    act(() => result.current.setText('3'))
    await act(async () => {
      result.current.save.mutate()
      await flush()
    })
    expect(saves(harness.requests)[0]?.body).toEqual({ userIds: ['user-3'], monthlyLimitCents: 300 })
  })

  it('keeps the shown members pickable while the next page loads', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { result } = renderState(pagedBackend(() => gate))
    await flush()
    act(() => result.current.loadMore())
    await flush()
    expect(result.current).toMatchObject({ isLoadingMore: true, isSearching: false, canPick: true, hasMore: true })
    act(() => result.current.toggleMember('user-1'))
    expect(result.current.picked.map((member) => member.userId)).toEqual(['user-1'])

    release()
    await flush()
    expect(result.current.isLoadingMore).toBe(false)
  })

  it('offers no more pages when the search has none, nor while a new search settles', async () => {
    const { result } = renderState(pagedBackend())
    await flush()
    expect(result.current.hasMore).toBe(true)

    act(() => result.current.setSearch('carol'))
    expect(result.current.hasMore).toBe(false)

    const single = renderState()
    await flush()
    expect(single.result.current.hasMore).toBe(false)
  })

  it('starts a new search from its first page after loading more', async () => {
    const { harness, result } = renderState(pagedBackend())
    await flush()
    act(() => result.current.loadMore())
    await flush()
    expect(result.current.matches).toHaveLength(3)

    act(() => result.current.setSearch('bob'))
    await flush()
    await flush()
    const first = memberLists(harness.requests).at(-1)
    expect([first?.search.get('q'), first?.search.get('cursor')]).toEqual(['bob', null])
    expect(result.current.matches.map((member) => member.userId)).toEqual(['user-1', 'user-2'])
  })

  it('needs a member and a valid amount to save, and complains only once something is typed', async () => {
    const { result } = renderState()
    await flush()
    expect(result.current).toMatchObject({ canSave: false, isAmountInvalid: true, showsAmountError: false })

    act(() => result.current.toggleMember('user-1'))
    act(() => result.current.setText('1.234'))
    expect(result.current).toMatchObject({ canSave: false, showsAmountError: true })

    act(() => result.current.setText('20'))
    expect(result.current.canSave).toBe(true)

    act(() => result.current.setText(''))
    act(() => result.current.setMode('remove'))
    expect(result.current).toMatchObject({ canSave: true, isAmountInvalid: false })
  })

  it('saves everyone picked in cents in one request, refreshes usage and reports the save', async () => {
    const { harness, onSaved, result } = renderState()
    const invalidate = spyOn(harness.queryClient, 'invalidateQueries')
    await flush()
    act(() => result.current.toggleMember('user-1'))
    act(() => result.current.toggleMember('user-2'))
    act(() => result.current.setText('12.5'))
    await act(async () => {
      result.current.save.mutate()
      await flush()
    })

    expect(saves(harness.requests).map((request) => request.body)).toEqual([
      { userIds: ['user-1', 'user-2'], monthlyLimitCents: 1250 },
    ])
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminQueryKeys.usage.all })
  })

  it('sends null to remove their own limits, and keeps the draft when the save fails', async () => {
    const { harness, onSaved, result } = renderState((request) =>
      request.method === 'PUT' ? { status: 404, body: { code: 'NOT_FOUND' } } : backend()(request),
    )
    await flush()
    act(() => result.current.toggleMember('user-1'))
    act(() => result.current.setMode('remove'))
    await act(async () => {
      result.current.save.mutate()
      await flush()
    })

    expect(saves(harness.requests)[0]?.body).toEqual({ userIds: ['user-1'], monthlyLimitCents: null })
    expect(result.current.save.error).toBeTruthy()
    expect(result.current.picked).toHaveLength(1)
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('refreshes usage but does not close a later opening when its save finishes after unmounting', async () => {
    const { harness, onSaved, result, unmount } = renderState()
    const invalidate = spyOn(harness.queryClient, 'invalidateQueries')
    await flush()
    act(() => result.current.toggleMember('user-1'))
    act(() => result.current.setText('5'))
    act(() => result.current.save.mutate())
    unmount()
    await flush()

    expect(saves(harness.requests)).toHaveLength(1)
    expect(onSaved).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminQueryKeys.usage.all })
  })
})
