/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { makeConnection, makeLocalGroup, makeScimGroup } from './agent-fixtures'
import { accessItems, grantBodyTarget, grantTargetKey, useGrantableGroups } from './use-grantable-groups'

const backend = (request: FakeRequest): FakeReply => {
  if (request.path === 'admin/groups') {
    return request.search.get('cursor')
      ? { body: { items: [makeLocalGroup('g2', 'Sales')], nextCursor: null } }
      : { body: { items: [makeLocalGroup('g1', 'Ops')], nextCursor: 'next' } }
  }
  if (request.path === 'admin/connections') {
    return {
      body: {
        items: [
          makeConnection(),
          makeConnection({ id: 'conn-2', name: 'Retired', status: 'scim_retired' }),
          makeConnection({ id: 'conn-3', name: 'SSO only', scim: null }),
        ],
      },
    }
  }
  if (request.path === 'admin/connections/conn-1/scim-groups') {
    return request.search.get('cursor')
      ? { body: { items: [makeScimGroup('s2', 'Design')], nextCursor: null } }
      : { body: { items: [makeScimGroup('s1', 'Engineering')], nextCursor: 'more' } }
  }
  return { status: 500 }
}

describe('useGrantableGroups', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('follows every page, and skips connections without an active SCIM side', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(() => useGrantableGroups(), { wrapper: harness.wrapper })
    await flush()

    expect(result.current.items).toEqual([
      { id: 'local:g1', label: 'Ops', target: { localGroupId: 'g1' } },
      { id: 'local:g2', label: 'Sales', target: { localGroupId: 'g2' } },
      {
        id: 'scim:conn-1:s1',
        label: 'Engineering',
        description: 'Entra',
        target: { identityConnectionId: 'conn-1', scimGroupId: 's1' },
      },
      {
        id: 'scim:conn-1:s2',
        label: 'Design',
        description: 'Entra',
        target: { identityConnectionId: 'conn-1', scimGroupId: 's2' },
      },
    ])
    expect(harness.requests.some((request) => request.path.includes('conn-2'))).toBe(false)
    expect(harness.requests.some((request) => request.path.includes('conn-3'))).toBe(false)
  })

  it('keys a saved grant as the picker does', () => {
    expect(
      grantTargetKey(
        grantBodyTarget({
          id: 'x',
          target: { kind: 'scim_group', connectionId: 'c', scimGroupId: 's', displayName: null },
        }),
      ),
    ).toBe('scim:c:s')
    expect(grantTargetKey(grantBodyTarget({ id: 'y', target: { kind: 'local_group', groupId: 'g', name: 'G' } }))).toBe(
      'local:g',
    )
  })

  it('keeps a current grant whose group can no longer be picked, labelled from the grant', () => {
    const grantable = [{ id: 'local:g1', label: 'Ops', target: { localGroupId: 'g1' } }]
    const { items, targets } = accessItems(
      grantable,
      [
        { id: 'a', target: { kind: 'local_group', groupId: 'g1', name: 'Ops' } },
        { id: 'b', target: { kind: 'scim_group', connectionId: 'c', scimGroupId: 's', displayName: null } },
        { id: 'c', target: { kind: 'scim_group', connectionId: 'c', scimGroupId: 't', displayName: 'Retired' } },
      ],
      'Unknown group',
    )
    expect(items).toEqual([
      ...grantable,
      { id: 'scim:c:s', label: 'Unknown group', target: { identityConnectionId: 'c', scimGroupId: 's' } },
      { id: 'scim:c:t', label: 'Retired', target: { identityConnectionId: 'c', scimGroupId: 't' } },
    ])
    expect(targets.get('scim:c:s')).toEqual({ identityConnectionId: 'c', scimGroupId: 's' })
    expect(targets.get('local:g1')).toEqual({ localGroupId: 'g1' })
  })
})
