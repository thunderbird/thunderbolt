/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { describeGroupWrite } from './request-scope'

const groups = '/scim/v2/Groups/g1'
const patch = (...operations: { op: string; path?: string; value?: unknown }[]) =>
  describeGroupWrite({ path: groups, method: 'PATCH', params: { groupId: 'g1' }, body: { Operations: operations } })

describe('describeGroupWrite', () => {
  it('maps create, replace and delete to one action each', () => {
    expect(describeGroupWrite({ path: '/scim/v2/Groups', method: 'POST' })).toEqual({
      groupId: null,
      actions: ['scim.group_created'],
    })
    expect(describeGroupWrite({ path: groups, method: 'PUT', params: { groupId: 'g1' } })?.actions).toEqual([
      'scim.group_updated',
    ])
    expect(describeGroupWrite({ path: groups, method: 'DELETE', params: { groupId: 'g1' } })?.actions).toEqual([
      'scim.group_deleted',
    ])
  })

  it('ignores other paths and methods', () => {
    expect(describeGroupWrite({ path: '/scim/v2/Users', method: 'POST' })).toBeNull()
    expect(describeGroupWrite({ path: groups, method: 'GET' })).toBeNull()
    expect(describeGroupWrite({})).toBeNull()
  })

  it('reads a members path, or a pathless value carrying members, as a membership change', () => {
    expect(patch({ op: 'add', path: 'members', value: [] })?.actions).toEqual(['scim.group_members_changed'])
    expect(patch({ op: 'remove', path: 'members[value eq "u1"]' })?.actions).toEqual(['scim.group_members_changed'])
    expect(patch({ op: 'add', value: { members: [] } })?.actions).toEqual(['scim.group_members_changed'])
  })

  it('reads any other operation as a group update, and a mix as both', () => {
    expect(patch({ op: 'replace', path: 'displayName', value: 'x' })?.actions).toEqual(['scim.group_updated'])
    expect(
      patch({ op: 'replace', path: 'displayName', value: 'x' }, { op: 'add', path: 'members', value: [] })?.actions,
    ).toEqual(['scim.group_updated', 'scim.group_members_changed'])
  })

  it('has nothing to record for a PATCH with no operations', () => {
    expect(patch()).toBeNull()
    expect(describeGroupWrite({ path: groups, method: 'PATCH' })).toBeNull()
  })
})
