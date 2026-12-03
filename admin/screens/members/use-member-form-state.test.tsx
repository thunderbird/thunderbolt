/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { adminRole, type AdminMember } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { makeMember } from './member-fixtures'
import { useMemberFormState } from './use-member-form-state'

const ops = { id: 'g1', name: 'Ops' }
const design = { id: 'g2', name: 'Design' }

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

  it('leaves groups before revoking the admin grant of an admin editing themselves', async () => {
    const self = makeMember({ userId: 'admin-1', groups: [ops, design], roles: [{ role: adminRole, from: 'local' }] })
    const { harness, result } = renderForm(self)
    await flush()

    act(() => result.current.setIsAdmin(false))
    act(() => result.current.setGroupIds([]))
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

    act(() => result.current.setGroupIds([]))
    expect(result.current.isSelfDemoting).toBe(false)
    act(() => result.current.setIsAdmin(false))
    expect(result.current.isSelfDemoting).toBe(true)
  })
})
