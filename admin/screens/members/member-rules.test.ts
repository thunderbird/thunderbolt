/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import { makeMember, makeScimMember, okta } from './member-fixtures'
import {
  getBlockState,
  getDetachState,
  getPurgeState,
  isAdmin,
  isEmailIdpManaged,
  isNameIdpManaged,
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

describe('isEmailIdpManaged', () => {
  it('is false for a local member', () => {
    expect(isEmailIdpManaged(makeMember())).toBe(false)
  })

  it('is true while an IdP manages the email', () => {
    expect(isEmailIdpManaged(makeScimMember('active'))).toBe(true)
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

describe('isAdmin', () => {
  it('is true for a local or bootstrap grant, and false without one', () => {
    for (const from of ['local', 'bootstrap'] as const) {
      expect(isAdmin(makeMember({ roles: [{ role: 'admin', from }] }))).toBe(true)
    }
    expect(isAdmin(makeMember())).toBe(false)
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
  it('is not offered for your own row', () => {
    expect(getPurgeState(makeMember({ userId: 'admin-1' }), 'admin-1', active)).toBeNull()
  })

  it('is available for an active local member', () => {
    expect(getPurgeState(makeMember(), 'admin-1', active)).toEqual({ available: true })
  })

  it('is disabled for an active member an IdP still vouches for', () => {
    expect(reasonOf(getPurgeState(makeScimMember('active'), 'admin-1', active))).toBe(
      'The identity provider still vouches for them. Remove them there first.',
    )
  })

  it('is available for a blocked member or one the IdP deleted', () => {
    const blocked = makeMember({
      access: { allowed: false, reason: 'blocked' },
      blocked: { at: '2026-11-02T00:00:00.000Z', by: 'admin-1', reason: null },
    })
    const deprovisioned = makeScimMember('removed', { access: { allowed: false, reason: 'deprovisioned' } })
    expect(getPurgeState(blocked, 'admin-1', active)).toEqual({ available: true })
    expect(getPurgeState(deprovisioned, 'admin-1', active)).toEqual({ available: true })
  })

  it('refuses a blocked member an IdP still vouches for', () => {
    const blocked = makeScimMember('active', { access: { allowed: false, reason: 'blocked' } })
    expect(reasonOf(getPurgeState(blocked, 'admin-1', active))).toBe(
      'The identity provider still vouches for them. Remove them there first.',
    )
    expect(getPurgeState(blocked, 'admin-1', retired)).toEqual({ available: true })
  })

  it('refuses while the IdP has only suspended the member', () => {
    const suspended = makeScimMember('suspended', { access: { allowed: false, reason: 'deprovisioned' } })
    expect(getPurgeState(suspended, 'admin-1', active)?.available).toBe(false)
    expect(getPurgeState(suspended, 'admin-1', retired)).toEqual({ available: true })
  })
})
