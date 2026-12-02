/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import type { Invitation } from '@shared/admin-api'
import { makeMember, makeScimMember, okta } from './member-fixtures'
import {
  getBlockState,
  getDetachState,
  getPurgeState,
  getRevokeAdminState,
  getInviteRolePickerState,
  getRolePickerState,
  invitationGrantsAdmin,
  isAdmin,
  isNameIdpManaged,
  isSelfDemotingEdit,
  isSelfDemotingGroupRemoval,
  type ConnectionStatusById,
} from './member-rules'
import type { Availability } from '../../components/guarded-action'

/** The refusal's English text, or null when the action can go through. */
const reasonOf = (state: Availability | null) => (state && !state.available ? i18n._(state.reason) : null)

const active: ConnectionStatusById = new Map([[okta.id, 'active']])
const retired: ConnectionStatusById = new Map([[okta.id, 'scim_retired']])

describe('isNameIdpManaged', () => {
  it('is false for a local member', () => {
    expect(isNameIdpManaged(makeMember())).toBe(false)
  })

  it('is true while an IdP manages the name', () => {
    expect(isNameIdpManaged(makeScimMember('active'))).toBe(true)
  })
})

describe('getBlockState', () => {
  it('refuses blocking yourself', () => {
    expect(reasonOf(getBlockState(makeMember(), 'user-1'))).toBe("You can't block yourself.")
  })

  it('allows blocking someone else, even when an IdP manages them', () => {
    expect(getBlockState(makeScimMember('active'), 'admin-1')).toEqual({ available: true })
  })
})

describe('getRevokeAdminState', () => {
  it('revokes a local or bootstrap grant without a confirm', () => {
    for (const from of ['local', 'bootstrap'] as const) {
      const member = makeMember({ roles: [{ role: 'admin', from }] })
      expect(isAdmin(member)).toBe(true)
      expect(getRevokeAdminState(member, 'admin-1')).toEqual({ available: true, confirmSelfDemotion: false })
    }
  })

  it('has nothing to revoke when admin comes only from a local or SCIM group', () => {
    const fromLocal = makeMember({ roles: [{ role: 'admin', from: 'local_group', groupId: 'g1', groupName: 'Ops' }] })
    const fromScim = makeMember({
      roles: [{ role: 'admin', from: 'scim', groupId: 's1', groupName: 'Admins', connectionId: okta.id }],
    })
    expect(getRevokeAdminState(fromLocal, 'admin-1').available).toBe(false)
    expect(getRevokeAdminState(fromScim, 'admin-1').available).toBe(false)
  })

  it('needs the self-demotion confirm when your own grant is your only admin source', () => {
    const self = makeMember({ userId: 'admin-1', roles: [{ role: 'admin', from: 'local' }] })
    expect(getRevokeAdminState(self, 'admin-1')).toEqual({ available: true, confirmSelfDemotion: true })
  })

  it('needs no confirm on your own grant while a group keeps you admin', () => {
    const self = makeMember({
      userId: 'admin-1',
      roles: [
        { role: 'admin', from: 'local' },
        { role: 'admin', from: 'local_group', groupId: 'g1', groupName: 'Ops' },
      ],
    })
    expect(getRevokeAdminState(self, 'admin-1')).toEqual({ available: true, confirmSelfDemotion: false })
  })
})

describe('getDetachState', () => {
  const scimSource = (member: ReturnType<typeof makeScimMember>) => member.sources[1]

  it('is not offered on a non-SCIM source', () => {
    const member = makeScimMember('removed')
    expect(getDetachState(member.sources[0], member, 'admin-1', active)).toBeNull()
  })

  it('allows detaching a link the IdP deleted', () => {
    const member = makeScimMember('removed')
    expect(getDetachState(scimSource(member), member, 'admin-1', active)).toEqual({ available: true })
  })

  it('refuses an active or suspended link on an active connection', () => {
    for (const status of ['active', 'suspended'] as const) {
      const member = makeScimMember(status)
      expect(getDetachState(scimSource(member), member, 'admin-1', active)?.available).toBe(false)
    }
  })

  it('treats an unknown connection status as active', () => {
    const member = makeScimMember('active')
    expect(getDetachState(scimSource(member), member, 'admin-1', new Map())?.available).toBe(false)
  })

  it('allows detaching any link on a retired SCIM side', () => {
    const member = makeScimMember('active')
    expect(getDetachState(scimSource(member), member, 'admin-1', retired)).toEqual({ available: true })
  })

  it('refuses detaching your own link', () => {
    const member = makeScimMember('removed', { userId: 'admin-1' })
    expect(reasonOf(getDetachState(scimSource(member), member, 'admin-1', active))).toBe(
      "You can't detach your own link.",
    )
  })
})

describe('getPurgeState', () => {
  it('is not offered while the member has access', () => {
    expect(getPurgeState(makeMember(), active)).toBeNull()
  })

  it('is available for a blocked member or one the IdP deleted', () => {
    const blocked = makeMember({
      access: { allowed: false, reason: 'blocked' },
      blocked: { at: '2026-11-02T00:00:00.000Z', by: 'admin-1', reason: null },
    })
    const deprovisioned = makeScimMember('removed', { access: { allowed: false, reason: 'deprovisioned' } })
    expect(getPurgeState(blocked, active)).toEqual({ available: true })
    expect(getPurgeState(deprovisioned, active)).toEqual({ available: true })
  })

  it('refuses while the IdP has only suspended the member', () => {
    const suspended = makeScimMember('suspended', { access: { allowed: false, reason: 'deprovisioned' } })
    expect(getPurgeState(suspended, active)?.available).toBe(false)
    expect(getPurgeState(suspended, retired)).toEqual({ available: true })
  })
})

describe('isSelfDemotingGroupRemoval', () => {
  const fromGroup = { role: 'admin', from: 'local_group', groupId: 'g1', groupName: 'Ops' } as const

  it('is true when the group is your only admin source', () => {
    expect(isSelfDemotingGroupRemoval(makeMember({ roles: [fromGroup] }), 'g1')).toBe(true)
  })

  it('is false when another group or a grant keeps you admin', () => {
    const otherGroup = { ...fromGroup, groupId: 'g2', groupName: 'Leads' }
    expect(isSelfDemotingGroupRemoval(makeMember({ roles: [fromGroup, otherGroup] }), 'g1')).toBe(false)
    expect(isSelfDemotingGroupRemoval(makeMember({ roles: [fromGroup, { role: 'admin', from: 'local' }] }), 'g1')).toBe(
      false,
    )
  })

  it('is false when the group gives you no admin role', () => {
    expect(isSelfDemotingGroupRemoval(makeMember({ roles: [{ role: 'admin', from: 'local' }] }), 'g1')).toBe(false)
    expect(isSelfDemotingGroupRemoval(makeMember(), 'g1')).toBe(false)
  })
})

describe('getRolePickerState', () => {
  const ops = { id: 'g1', name: 'Ops', roles: ['admin'] }
  const design = { id: 'g2', name: 'Design', roles: [] }
  const opsAdmin = { role: 'admin', from: 'local_group', groupId: 'g1', groupName: 'Ops' } as const
  const opsSource = { from: 'local_group', groupId: 'g1', groupName: 'Ops' } as const
  const oktaAdmin = {
    role: 'admin',
    from: 'scim',
    groupId: 'sg1',
    groupName: 'Engineering',
    connectionId: okta.id,
  } as const

  it('follows the draft for a member whose admin comes only from their own grant', () => {
    const member = makeMember({ roles: [{ role: 'admin', from: 'local' }] })

    expect(getRolePickerState(member, { isAdmin: true, groupIds: [] }, [])).toEqual({
      value: 'admin',
      isLocked: false,
      groupSources: [],
      hasBootstrapGrant: false,
    })
    expect(getRolePickerState(member, { isAdmin: false, groupIds: [] }, []).value).toBe('member')
  })

  it('locks Admin on when only a local group makes them admin, naming the group', () => {
    const member = makeMember({ groups: [ops], roles: [opsAdmin] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: ['g1'] }, [ops, design])).toEqual({
      value: 'admin',
      isLocked: true,
      groupSources: [opsSource],
      hasBootstrapGrant: false,
    })
  })

  it('names the local group from the member before the groups load', () => {
    const member = makeMember({ groups: [ops], roles: [opsAdmin] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: ['g1'] }, undefined)).toMatchObject({
      isLocked: true,
      groupSources: [opsSource],
    })
  })

  it("trusts the member's own roles over a stale group list for a group they are in", () => {
    const member = makeMember({ groups: [ops], roles: [] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: ['g1'] }, [ops]).isLocked).toBe(false)
  })

  it('locks Admin on for a SCIM group, naming the group and its connection', () => {
    const member = makeScimMember('active', { roles: [oktaAdmin] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: [] }, [])).toMatchObject({
      value: 'admin',
      isLocked: true,
      groupSources: [
        { from: 'scim', groupId: 'sg1', groupName: 'Engineering', connectionId: okta.id, connectionName: 'Okta' },
      ],
    })
  })

  it('keeps the picker open for a SCIM admin with their own grant too', () => {
    const member = makeScimMember('active', { roles: [{ role: 'admin', from: 'local' }, oktaAdmin] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: [] }, [])).toMatchObject({
      value: 'member',
      isLocked: false,
    })
  })

  it('follows the draft groups: leaving the admin group unlocks, joining one locks', () => {
    const member = makeMember({ groups: [ops], roles: [opsAdmin] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: [] }, [ops, design])).toMatchObject({
      value: 'member',
      isLocked: false,
      groupSources: [],
    })
    expect(getRolePickerState(makeMember(), { isAdmin: false, groupIds: ['g1'] }, [ops, design])).toMatchObject({
      value: 'admin',
      isLocked: true,
    })
  })

  it('locks once Admin, picked and then joined with an admin group, is picked back to Member', () => {
    const member = makeMember()

    expect(getRolePickerState(member, { isAdmin: true, groupIds: ['g1'] }, [ops]).isLocked).toBe(false)
    expect(getRolePickerState(member, { isAdmin: false, groupIds: ['g1'] }, [ops])).toMatchObject({
      value: 'admin',
      isLocked: true,
    })
  })

  it('keeps the picker open when they also hold their own grant, so Member removes only that', () => {
    const member = makeMember({ groups: [ops], roles: [{ role: 'admin', from: 'local' }, opsAdmin] })

    expect(getRolePickerState(member, { isAdmin: false, groupIds: ['g1'] }, [ops])).toEqual({
      value: 'member',
      isLocked: false,
      groupSources: [opsSource],
      hasBootstrapGrant: false,
    })
  })

  it('says the grant is the bootstrap admin’s while the draft keeps it, beside an admin group', () => {
    const member = makeMember({ groups: [ops], roles: [{ role: 'admin', from: 'bootstrap' }, opsAdmin] })

    expect(getRolePickerState(member, { isAdmin: true, groupIds: ['g1'] }, [ops])).toEqual({
      value: 'admin',
      isLocked: false,
      groupSources: [opsSource],
      hasBootstrapGrant: true,
    })
    expect(getRolePickerState(member, { isAdmin: false, groupIds: ['g1'] }, [ops]).hasBootstrapGrant).toBe(false)
  })
})

describe('getInviteRolePickerState', () => {
  const admins = { id: 'g1', name: 'Admins', roles: ['admin'] }
  const design = { id: 'g2', name: 'Design', roles: [] }

  it('follows the chosen role, and locks Admin on while a chosen group maps to admin', () => {
    expect(getInviteRolePickerState({ role: 'member', groupIds: ['g2'] }, [admins, design])).toMatchObject({
      value: 'member',
      isLocked: false,
    })
    expect(getInviteRolePickerState({ role: 'member', groupIds: ['g1', 'g2'] }, [admins, design])).toEqual({
      value: 'admin',
      isLocked: true,
      groupSources: [{ from: 'local_group', groupId: 'g1', groupName: 'Admins' }],
      hasBootstrapGrant: false,
    })
    expect(getInviteRolePickerState({ role: 'admin', groupIds: ['g1'] }, [admins]).isLocked).toBe(false)
  })
})

describe('isSelfDemotingEdit', () => {
  const ops = { id: 'g1', name: 'Ops', roles: ['admin'] }
  const design = { id: 'g2', name: 'Design', roles: ['admin'] }
  const self = makeMember({
    userId: 'admin-1',
    groups: [ops],
    roles: [{ role: 'admin', from: 'local_group', groupId: 'g1', groupName: 'Ops' }],
  })

  it('agrees with the picker: leaving one admin group for another keeps you admin', () => {
    const draft = { isAdmin: false, groupIds: ['g2'] }

    expect(isSelfDemotingEdit(self, 'admin-1', draft, [ops, design])).toBe(false)
    expect(getRolePickerState(self, draft, [ops, design]).value).toBe('admin')
  })

  it('confirms when the draft keeps no source of admin, and never for someone else', () => {
    const draft = { isAdmin: false, groupIds: [] }

    expect(isSelfDemotingEdit(self, 'admin-1', draft, [ops, design])).toBe(true)
    expect(getRolePickerState(self, draft, [ops, design]).value).toBe('member')
    expect(isSelfDemotingEdit(self, 'someone-else', draft, [ops, design])).toBe(false)
  })

  it('never confirms dropping your own grant while a SCIM group still makes you admin', () => {
    const scimSelf = makeScimMember('active', {
      userId: 'admin-1',
      roles: [
        { role: 'admin', from: 'local' },
        { role: 'admin', from: 'scim', groupId: 'sg1', groupName: 'Engineering', connectionId: okta.id },
      ],
    })

    expect(isSelfDemotingEdit(scimSelf, 'admin-1', { isAdmin: false, groupIds: [] }, [])).toBe(false)
  })
})

describe('invitationGrantsAdmin', () => {
  const invitation = (overrides: Partial<Invitation>): Invitation => ({
    id: 'i1',
    email: 'a@example.com',
    name: null,
    role: 'member',
    groups: [],
    joined: null,
    heldReason: null,
    status: 'pending',
    expiresAt: '2026-12-01T00:00:00.000Z',
    idpOverride: false,
    invitedBy: null,
    createdAt: '2026-11-24T00:00:00.000Z',
    ...overrides,
  })

  it('is true for the admin role or a group that maps to admin', () => {
    expect(invitationGrantsAdmin(invitation({}))).toBe(false)
    expect(invitationGrantsAdmin(invitation({ role: 'admin' }))).toBe(true)
    expect(invitationGrantsAdmin(invitation({ groups: [{ id: 'g1', name: 'Admins', roles: ['admin'] }] }))).toBe(true)
    expect(invitationGrantsAdmin(invitation({ groups: [{ id: 'g2', name: 'Design', roles: [] }] }))).toBe(false)
  })
})
