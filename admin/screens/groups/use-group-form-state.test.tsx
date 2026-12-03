/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { useMembersPageState } from '../members/use-members-page-state'
import { ada, groupBackend } from './group-fixtures'
import { useGroupFormState } from './use-group-form-state'
import { useGroupPanelState } from './use-group-panel-state'

const renderForm = (respond: (request: FakeRequest) => FakeReply, groupId: string | null = 'g1', onSaved = mock()) => {
  const harness = createAdminTestHarness(respond)
  const rendered = renderHook(
    () => {
      const panel = useGroupPanelState(groupId)
      return useGroupFormState(panel, { onDirtyChange: () => {}, onSaved })
    },
    { wrapper: harness.wrapper },
  )
  return { harness, onSaved, ...rendered }
}

const changes = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET')

describe('useGroupFormState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('is a new group only when no group is opened, not when its load failed', async () => {
    const created = renderForm(groupBackend(), null)
    expect(created.result.current.isNew).toBe(true)

    const failed = renderForm(() => ({ status: 500, body: { code: 'INTERNAL' } }))
    await flush()
    expect(failed.result.current.isNew).toBe(false)
  })

  it('offers only members who are not in the group yet', async () => {
    const { result } = renderForm(groupBackend())
    await flush()

    expect(result.current.candidates.map((member) => member.userId)).toEqual(['user-2'])
  })

  it('searches for members to add on the server', async () => {
    const { harness, result } = renderForm(groupBackend())
    await flush()

    act(() => result.current.setSearch(' bob '))
    await flush()

    expect(harness.requests.at(-1)).toMatchObject({ path: 'admin/members' })
    expect(harness.requests.at(-1)?.search.get('q')).toBe('bob')
  })

  it('reads the same paged cache entry as the Members page for the same search', async () => {
    const harness = createAdminTestHarness(groupBackend())
    const { result } = renderHook(
      () => ({
        form: useGroupFormState(useGroupPanelState('g1'), { onDirtyChange: () => {}, onSaved: () => {} }),
        page: useMembersPageState(),
      }),
      { wrapper: harness.wrapper },
    )
    await flush()

    const entries = harness.queryClient
      .getQueryCache()
      .findAll({ queryKey: adminQueryKeys.members.list(undefined) })
      .map((query) => query.queryKey)
    expect(entries).toHaveLength(1)
    expect(result.current.page.list.items).toHaveLength(2)
    expect(result.current.form.candidates).toHaveLength(1)
  })

  it('changes nothing until Save, then sends only what changed', async () => {
    const { harness, result, onSaved } = renderForm(groupBackend())
    await flush()

    act(() => result.current.setDescription('On call'))
    act(() => result.current.addMembers([{ userId: 'user-2', label: 'Bob' }]))
    act(() => result.current.removeMember('user-1'))
    act(() => result.current.confirmRemoval())
    await flush()
    expect(changes(harness.requests)).toEqual([])

    act(() => result.current.save.mutate())
    await flush()

    expect(changes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/groups/g1', body: { description: 'On call' } },
      { method: 'POST', path: 'admin/groups/g1/members', body: { userId: 'user-2' } },
      { method: 'DELETE', path: 'admin/groups/g1/members/user-1' },
    ])
    expect(onSaved).toHaveBeenCalledWith('g1')
  })

  it('asks before taking a current member off, and leaves them on when the admin cancels', async () => {
    const { result } = renderForm(groupBackend())
    await flush()

    act(() => result.current.removeMember('user-1'))
    expect(result.current.pendingRemoval).toEqual({ person: 'Ada Lovelace', group: 'Ops' })
    expect(result.current.draft.removed).toEqual([])

    act(() => result.current.cancelRemoval())
    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.draft.removed).toEqual([])
    expect(result.current.canSave).toBe(false)

    act(() => result.current.removeMember('user-1'))
    act(() => result.current.confirmRemoval())
    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.draft.removed).toEqual(['user-1'])
    expect(result.current.canSave).toBe(true)
  })

  it('takes someone picked in this edit off at once, without asking', async () => {
    const { result } = renderForm(groupBackend())
    await flush()

    act(() => result.current.addMembers([{ userId: 'user-2', label: 'Bob' }]))
    act(() => result.current.removeMember('user-2'))

    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.draft.added).toEqual([])
  })

  it('lists someone picked in this edit once a refetch shows them in the group, and asks before taking them off', async () => {
    const respond = groupBackend()
    let bobInGroup = false
    const { harness, result } = renderForm((request) =>
      bobInGroup && request.method === 'GET' && request.path === 'admin/groups/g1/members'
        ? {
            body: {
              items: [ada, { ...ada, userId: 'user-2', email: 'bob@example.com', name: 'Bob' }],
              nextCursor: null,
            },
          }
        : respond(request),
    )
    await flush()

    act(() => result.current.addMembers([{ userId: 'user-2', label: 'Bob' }]))
    bobInGroup = true
    await act(() => harness.queryClient.invalidateQueries())
    await flush()

    expect(result.current.picked).toEqual([])
    expect(result.current.canSave).toBe(false)
    act(() => result.current.removeMember('user-2'))
    expect(result.current.pendingRemoval).toEqual({ person: 'Bob', group: 'Ops' })
  })

  it('creates a group with its members', async () => {
    const { harness, result, onSaved } = renderForm(groupBackend(), null)
    await flush()
    expect(result.current.canSave).toBe(false)

    act(() => result.current.setName('Design'))
    act(() => result.current.addMembers([{ userId: 'user-2', label: 'Bob' }]))
    act(() => result.current.save.mutate())
    await flush()

    expect(changes(harness.requests)).toMatchObject([
      { method: 'POST', path: 'admin/groups', body: { name: 'Design', description: '' } },
      { method: 'POST', path: 'admin/groups/g-new/members', body: { userId: 'user-2' } },
    ])
    expect(onSaved).toHaveBeenCalledWith('g-new')
  })

  it('retries a create that failed halfway on the group it created, running only the unfinished steps', async () => {
    const respond = groupBackend()
    let failAdd = true
    const { harness, result, onSaved } = renderForm((request) => {
      if (failAdd && request.method === 'POST' && request.path === 'admin/groups/g-new/members') {
        failAdd = false
        return { status: 500, body: { error: 'INTERNAL' } }
      }
      return respond(request)
    }, null)
    await flush()

    act(() => result.current.setName('Design'))
    act(() => result.current.addMembers([{ userId: 'user-2', label: 'Bob' }]))
    act(() => result.current.save.mutate())
    await flush()
    expect(result.current.save.isError).toBe(true)
    expect(onSaved).not.toHaveBeenCalled()

    harness.requests.length = 0
    act(() => result.current.setName('Design team'))
    act(() => result.current.save.mutate())
    await flush()

    expect(changes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/groups/g-new', body: { name: 'Design team' } },
      { method: 'POST', path: 'admin/groups/g-new/members', body: { userId: 'user-2' } },
    ])
    expect(onSaved).toHaveBeenCalledWith('g-new')
  })

  it('removes on retry anyone a failed create added and the admin has since taken off the list', async () => {
    const respond = groupBackend()
    let failBob = true
    const { harness, result, onSaved } = renderForm((request) => {
      const addsBob =
        request.method === 'POST' &&
        request.path === 'admin/groups/g-new/members' &&
        (request.body as { userId: string }).userId === 'user-2'
      if (failBob && addsBob) {
        failBob = false
        return { status: 500, body: { error: 'INTERNAL' } }
      }
      return respond(request)
    }, null)
    await flush()

    act(() => result.current.setName('Design'))
    act(() =>
      result.current.addMembers([
        { userId: 'user-1', label: 'Ada' },
        { userId: 'user-2', label: 'Bob' },
      ]),
    )
    act(() => result.current.save.mutate())
    await flush()
    expect(result.current.save.isError).toBe(true)

    harness.requests.length = 0
    act(() => result.current.removeMember('user-1'))
    act(() => result.current.save.mutate())
    await flush()

    expect(changes(harness.requests)).toMatchObject([
      { method: 'POST', path: 'admin/groups/g-new/members', body: { userId: 'user-2' } },
      { method: 'DELETE', path: 'admin/groups/g-new/members/user-1' },
    ])
    expect(onSaved).toHaveBeenCalledWith('g-new')
  })

  describe('a save finishing', () => {
    const runSave = async (leaveBeforeFinish: boolean) => {
      const harness = createAdminTestHarness(groupBackend())
      const invalidated = spyOn(harness.queryClient, 'invalidateQueries')
      const onSaved = mock()
      const onDirtyChange = mock()
      const { result, unmount } = renderHook(
        () => useGroupFormState(useGroupPanelState('g1'), { onDirtyChange, onSaved }),
        { wrapper: harness.wrapper },
      )
      await flush()
      act(() => result.current.setDescription('On call'))
      onDirtyChange.mockClear()
      act(() => result.current.save.mutate())
      if (leaveBeforeFinish) {
        unmount()
      }
      await flush()
      return { onSaved, onDirtyChange, invalidated }
    }

    it('reselects the group and clears the dirty flag while the form is open', async () => {
      const { onSaved, onDirtyChange } = await runSave(false)
      expect(onSaved).toHaveBeenCalledWith('g1')
      expect(onDirtyChange).toHaveBeenCalledWith(false)
    })

    it('leaves the page alone after the admin left the form, but still refreshes the cache', async () => {
      const { onSaved, onDirtyChange, invalidated } = await runSave(true)
      expect(onSaved).not.toHaveBeenCalled()
      expect(onDirtyChange).not.toHaveBeenCalled()
      expect(invalidated).toHaveBeenCalledWith({ queryKey: adminQueryKeys.groups.all })
    })
  })
})
