/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { localSource } from './member-fixtures'
import { useInvitePanelState } from './use-invite-panel-state'

const invitation = { id: 'inv-1', email: 'new@example.com', status: 'pending' }

const respond = ({ method, path }: FakeRequest): FakeReply => {
  if (path === 'admin/groups') {
    return { body: { items: [{ id: 'g1', name: 'Ops', source: localSource }], nextCursor: null } }
  }
  if (path === 'admin/org-agents/open-access') {
    return { body: { items: [] } }
  }
  if (path === 'admin/org-agents/grants') {
    return { body: { items: [] } }
  }
  return method === 'POST' ? { body: invitation } : { status: 404, body: {} }
}

const renderState = (onInvited = mock()) => {
  const harness = createAdminTestHarness(respond)
  const onDirtyChange = mock((_dirty: boolean) => {})
  const rendered = renderHook(() => useInvitePanelState({ onInvited, onDirtyChange }), {
    wrapper: harness.wrapper,
  })
  return { harness, onDirtyChange, ...rendered }
}

describe('useInvitePanelState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('counts any field as an edit, and none once each is back to empty', async () => {
    const { result, onDirtyChange } = renderState()
    await flush()

    act(() => result.current.setEmail('ada@example.com'))
    act(() => result.current.setEmail(''))
    act(() => result.current.setName('Ada'))
    act(() => result.current.setName(' '))
    act(() => result.current.addGroup('g1'))
    act(() => result.current.removeGroup('g1'))

    expect(onDirtyChange.mock.calls.map(([dirty]) => dirty)).toEqual([true, false, true, false, true, false])
  })

  it('sends only the address when nothing else was chosen', async () => {
    const { harness, result } = renderState()
    await flush()

    act(() => result.current.setName('  '))
    act(() => result.current.setEmail(' ada@example.com '))
    act(() => result.current.invite())
    await flush()

    expect(harness.requests.filter((request) => request.method === 'POST')).toEqual([
      expect.objectContaining({ path: 'admin/invitations', body: { email: 'ada@example.com' } }),
    ])
  })

  describe('an invitation being sent', () => {
    const runInvite = async (leaveBeforeFinish: boolean) => {
      const onInvited = mock()
      const { harness, result, unmount } = renderState(onInvited)
      const invalidated = spyOn(harness.queryClient, 'invalidateQueries')
      act(() => result.current.setEmail('new@example.com'))
      act(() => result.current.invite())
      if (leaveBeforeFinish) {
        unmount()
      }
      await flush()
      return { onInvited, invalidated }
    }

    it('selects the invitation while the panel is open', async () => {
      const { onInvited } = await runInvite(false)
      expect(onInvited).toHaveBeenCalledWith(invitation)
    })

    it('does not select it after the admin left the panel, but still refreshes the list', async () => {
      const { onInvited, invalidated } = await runInvite(true)
      expect(onInvited).not.toHaveBeenCalled()
      expect(invalidated).toHaveBeenCalledWith({ queryKey: adminQueryKeys.invitations.all })
    })
  })
})
