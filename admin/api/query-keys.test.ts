/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { adminQueryKeys } from './query-keys'

const startsWith = (key: readonly unknown[], prefix: readonly unknown[]) =>
  prefix.every((part, index) => key[index] === part)

describe('adminQueryKeys', () => {
  it('gives requests and quota settings distinct keys under the usage prefix', () => {
    const { usage } = adminQueryKeys
    expect(startsWith(usage.quotas, usage.all)).toBe(true)
    expect(startsWith(usage.requests, usage.all)).toBe(true)
    expect([...usage.requests]).not.toEqual([...usage.quotas])
  })
  it('puts every list under its area, so invalidating the area refreshes it', () => {
    expect(
      startsWith(adminQueryKeys.auditEvents.list({ action: 'scim.request' }), adminQueryKeys.auditEvents.all),
    ).toBe(true)
    expect(
      startsWith(adminQueryKeys.linkReviews.list({ status: 'pending', limit: 100 }), adminQueryKeys.linkReviews.all),
    ).toBe(true)
    expect(startsWith(adminQueryKeys.waitlist.list({ q: 'ada' }), adminQueryKeys.waitlist.all)).toBe(true)
    expect(startsWith(adminQueryKeys.waitlist.all, adminQueryKeys.all)).toBe(true)
    expect(startsWith(adminQueryKeys.members.detail('u1'), adminQueryKeys.all)).toBe(true)
    expect(startsWith(adminQueryKeys.members.list('ada', 'admin'), adminQueryKeys.members.all)).toBe(true)
    expect(adminQueryKeys.members.list('ada', 'admin')).not.toEqual(adminQueryKeys.members.list('ada'))
  })

  it("keeps an audit event's own read out of the lists an open panel takes its placeholder from", () => {
    expect(startsWith(adminQueryKeys.auditEvents.list({}), adminQueryKeys.auditEvents.lists)).toBe(true)
    expect(startsWith(adminQueryKeys.auditEvents.detail('e1'), adminQueryKeys.auditEvents.lists)).toBe(false)
    expect(startsWith(adminQueryKeys.auditEvents.detail('e1'), adminQueryKeys.auditEvents.all)).toBe(true)
  })

  it('puts every org resource key under admin', () => {
    const keys = [
      adminQueryKeys.orgPolicies,
      adminQueryKeys.orgConnections.list(),
      adminQueryKeys.orgMcpServers.list(),
      adminQueryKeys.orgMcpServers.test('s1', '2026-11-30T12:00:00.000Z'),
      adminQueryKeys.orgModels.list(),
      adminQueryKeys.orgSkills.list(),
      adminQueryKeys.orgAgents.list(),
      adminQueryKeys.orgGrants.forMember('u1'),
      adminQueryKeys.orgGrants.forLocalGroup('g1'),
      adminQueryKeys.orgGrants.forConnection('c1'),
    ]
    for (const key of keys) {
      expect(startsWith(key, adminQueryKeys.all)).toBe(true)
    }
    expect(startsWith(adminQueryKeys.orgGrants.forConnection('c1'), adminQueryKeys.orgGrants.all)).toBe(true)
  })

  it('keys a list on its whole query', () => {
    expect(adminQueryKeys.linkReviews.list({ status: 'pending', limit: 100 })).not.toEqual(
      adminQueryKeys.linkReviews.list({ status: 'pending' }),
    )
  })
})
