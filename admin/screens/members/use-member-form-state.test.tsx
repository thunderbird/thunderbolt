/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { adminRole, type AdminMember } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { localSource, makeMember } from './member-fixtures'
import { useMemberFormState } from './use-member-form-state'

const ops = { id: 'g1', name: 'Ops', source: localSource }
const design = { id: 'g2', name: 'Design', source: localSource }

/** A backend with no other groups, answering every change with an empty body. */
const respond = ({ method, path }: FakeRequest): FakeReply =>
  method === 'GET' && path === 'admin/groups' ? { body: { items: [], nextCursor: null } } : { body: {} }

/** The form for `member`, edited by the test session's admin, admin-1. */
const renderForm = (member: AdminMember) => {
  const harness = createAdminTestHarness(respond)
  const rendered = renderHook(
    () => useMemberFormState(member, 'admin-1', { onDirtyChange: () => {}, onSaved: () => {} }),
    { wrapper: harness.wrapper },
  )
  return { harness, ...rendered }
}

const changes = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET')

describe('useMemberFormState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  describe('a save finishing', () => {
    const runSave = async (leaveBeforeFinish: boolean) => {
      const harness = createAdminTestHarness(respond)
      const invalidated = spyOn(harness.queryClient, 'invalidateQueries')
      const onSaved = mock()
      const onDirtyChange = mock()
      const { result, unmount } = renderHook(
        () => useMemberFormState(makeMember({ userId: 'user-9' }), 'admin-1', { onDirtyChange, onSaved }),
        { wrapper: harness.wrapper },
      )
      await flush()
      act(() => result.current.setName('Renamed'))
      onDirtyChange.mockClear()
      act(() => result.current.save.mutate())
      if (leaveBeforeFinish) {
        unmount()
      }
      await flush()
      return { onSaved, onDirtyChange, invalidated }
    }

    it('reselects the member and clears the dirty flag while the form is open', async () => {
      const { onSaved, onDirtyChange } = await runSave(false)
      expect(onSaved).toHaveBeenCalled()
      expect(onDirtyChange).toHaveBeenCalledWith(false)
    })

    it('leaves the page alone after the admin left the form, but still refreshes the cache', async () => {
      const { onSaved, onDirtyChange, invalidated } = await runSave(true)
      expect(onSaved).not.toHaveBeenCalled()
      expect(onDirtyChange).not.toHaveBeenCalled()
      expect(invalidated).toHaveBeenCalledWith({ queryKey: adminQueryKeys.members.all })
    })
  })

  it('sends a changed name and email in one update, and only the changed one alone', async () => {
    const { harness, result } = renderForm(makeMember())
    await flush()

    act(() => result.current.setEmail(' new@example.com '))
    act(() => result.current.save.mutate())
    await flush()
    act(() => result.current.setName('Ada'))
    act(() => result.current.save.mutate())
    await flush()

    expect(changes(harness.requests).map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'PATCH', path: 'admin/members/user-1', body: { email: 'new@example.com' } },
      { method: 'PATCH', path: 'admin/members/user-1', body: { name: 'Ada', email: 'new@example.com' } },
    ])
  })

  it('does not count a case-only email edit as a change', async () => {
    const { result } = renderForm(makeMember({ email: 'ada@example.com' }))
    await flush()

    act(() => result.current.setEmail('Ada@Example.com'))

    expect(result.current.canSave).toBe(false)
  })

  it('cannot save an emptied email', async () => {
    const { result } = renderForm(makeMember())
    await flush()

    act(() => result.current.setEmail(' '))

    expect(result.current.canSave).toBe(false)
  })

  it('leaves groups before revoking the admin grant of an admin editing themselves', async () => {
    const self = makeMember({ userId: 'admin-1', groups: [ops, design], roles: [{ role: adminRole, from: 'local' }] })
    const { harness, result } = renderForm(self)
    await flush()

    act(() => result.current.setIsAdmin(false))
    for (const groupId of ['g1', 'g2']) {
      act(() => result.current.removeGroup(groupId))
      act(() => result.current.confirmRemoval())
    }
    act(() => result.current.save.mutate())
    await flush()

    expect(changes(harness.requests)).toMatchObject([
      { method: 'DELETE', path: 'admin/groups/g1/members/admin-1' },
      { method: 'DELETE', path: 'admin/groups/g2/members/admin-1' },
      { method: 'DELETE', path: 'admin/members/admin-1/roles/admin' },
    ])
  })

  it('confirms only a revoke of your own grant, never leaving a group', async () => {
    const self = makeMember({ userId: 'admin-1', groups: [ops], roles: [{ role: adminRole, from: 'local' }] })
    const { result } = renderForm(self)
    await flush()

    act(() => result.current.removeGroup('g1'))
    act(() => result.current.confirmRemoval())
    expect(result.current.isSelfDemoting).toBe(false)
    act(() => result.current.setIsAdmin(false))
    expect(result.current.isSelfDemoting).toBe(true)
  })

  it('asks before taking off a group the member is in, and keeps it when the admin cancels', async () => {
    const { result } = renderForm(makeMember({ groups: [ops] }))
    await flush()

    act(() => result.current.removeGroup('g1'))
    expect(result.current.pendingRemoval).toEqual({ person: 'Ada Lovelace', group: 'Ops' })
    expect(result.current.draft.groupIds).toEqual(['g1'])

    act(() => result.current.cancelRemoval())
    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.draft.groupIds).toEqual(['g1'])
    expect(result.current.canSave).toBe(false)

    act(() => result.current.removeGroup('g1'))
    act(() => result.current.confirmRemoval())
    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.draft.groupIds).toEqual([])
    expect(result.current.canSave).toBe(true)
  })

  it('takes off a group picked in this edit at once, without asking', async () => {
    const { result } = renderForm(makeMember({ groups: [ops] }))
    await flush()

    act(() => result.current.addGroup('g2'))
    act(() => result.current.removeGroup('g2'))

    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.draft.groupIds).toEqual(['g1'])
  })

  it('asks for a group the edit started from even after another admin took the member out of it', async () => {
    const harness = createAdminTestHarness((request) =>
      request.path === 'admin/groups' ? { body: { items: [ops, design], nextCursor: null } } : respond(request),
    )
    const { result, rerender } = renderHook(
      ({ member }) => useMemberFormState(member, 'admin-1', { onDirtyChange: () => {}, onSaved: () => {} }),
      { wrapper: harness.wrapper, initialProps: { member: makeMember({ groups: [ops, design] }) } },
    )
    await flush()

    // Ops is kept off, Design is still on: the edit's baseline holds both.
    act(() => result.current.removeGroup('g1'))
    act(() => result.current.confirmRemoval())
    rerender({ member: makeMember({ groups: [ops] }) })
    act(() => result.current.removeGroup('g2'))
    expect(result.current.pendingRemoval).toEqual({ person: 'Ada Lovelace', group: 'Design' })
  })

  it('drops the confirm when a refetch takes the member out of the group first', async () => {
    const harness = createAdminTestHarness(respond)
    const { result, rerender } = renderHook(
      ({ member }) => useMemberFormState(member, 'admin-1', { onDirtyChange: () => {}, onSaved: () => {} }),
      { wrapper: harness.wrapper, initialProps: { member: makeMember({ groups: [ops] }) } },
    )
    await flush()

    act(() => result.current.removeGroup('g1'))
    expect(result.current.pendingRemoval).not.toBeNull()
    rerender({ member: makeMember() })

    expect(result.current.pendingRemoval).toBeNull()
    expect(result.current.canSave).toBe(false)
  })
})
