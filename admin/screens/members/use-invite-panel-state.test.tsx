/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { useInvitePanelState } from './use-invite-panel-state'

const respond = ({ method, path }: FakeRequest): FakeReply => {
  if (path === 'admin/groups') {
    return { body: { items: [{ id: 'g1', name: 'Ops', roles: [] }], nextCursor: null } }
  }
  if (path === 'admin/org-agents/open-access') {
    return { body: { items: [] } }
  }
  if (path === 'admin/org-agents/grants') {
    return { body: { items: [] } }
  }
  return method === 'POST' ? { body: {} } : { status: 404, body: {} }
}

const renderState = () => {
  const harness = createAdminTestHarness(respond)
  const onDirtyChange = mock((_dirty: boolean) => {})
  const rendered = renderHook(() => useInvitePanelState({ onInvited: () => {}, onDirtyChange }), {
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
    act(() => result.current.setRole('admin'))
    act(() => result.current.setRole('member'))
    act(() => result.current.setGroupIds(['g1']))
    act(() => result.current.setGroupIds([]))

    expect(onDirtyChange.mock.calls.map(([dirty]) => dirty)).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
    ])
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
})
