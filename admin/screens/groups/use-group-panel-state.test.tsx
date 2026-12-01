/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { cursorListKey } from '../../api/use-cursor-list'
import { createAdminTestHarness, flush } from '../../test-utils'
import { engineering, groupBackend, ops, reviewerGrant } from './group-fixtures'
import { useGroupPanelState } from './use-group-panel-state'

describe('useGroupPanelState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it("opens on the group from the page's list, whatever its search, ignoring the picker's plain array", () => {
    const harness = createAdminTestHarness(groupBackend())
    // The member form's picker reads every group with a plain `useQuery` under the lists key.
    harness.queryClient.setQueryData(adminQueryKeys.groups.listAll(), [{ ...ops, name: 'Stale' }])
    harness.queryClient.setQueryData(cursorListKey(adminQueryKeys.groups.list('op')), {
      pages: [{ items: [ops], nextCursor: null }],
      pageParams: [undefined],
    })

    const { result } = renderHook(() => useGroupPanelState('g1'), { wrapper: harness.wrapper })

    expect(result.current.group.data).toEqual(ops)
  })

  it('reads the agents granted to the group', async () => {
    const harness = createAdminTestHarness(groupBackend())
    const { result } = renderHook(() => useGroupPanelState('g1'), { wrapper: harness.wrapper })
    await flush()

    const read = harness.requests.find((request) => request.path === 'admin/org-agents/grants')
    expect(read?.search.get('localGroupId')).toBe('g1')
    expect(result.current.agents.data).toEqual([reviewerGrant])
  })

  it('reads no agents for a new group', async () => {
    const harness = createAdminTestHarness(groupBackend())
    renderHook(() => useGroupPanelState(null), { wrapper: harness.wrapper })
    await flush()

    expect(harness.requests.some((request) => request.path === 'admin/org-agents/grants')).toBe(false)
  })

  it('reads no agents for a synced group, which is granted them through its connection', async () => {
    const respond = groupBackend()
    const harness = createAdminTestHarness((request) =>
      request.path === 'admin/groups/scim-g1' ? { body: engineering } : respond(request),
    )
    renderHook(() => useGroupPanelState('scim-g1'), { wrapper: harness.wrapper })
    await flush()

    expect(harness.requests.some((request) => request.path === 'admin/org-agents/grants')).toBe(false)
  })
})
