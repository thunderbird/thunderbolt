/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, identityConnection, memberRoleGrant, orgMembership, orgUsageLimit, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createAdminTestApp, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection, seedScimGroup } from '@/test-utils/org-groups'
import type { SetUsageLimitBody, UsageLimitList } from '@shared/admin-api'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

describe('admin usage limits API', () => {
  let harness: TestAppHandle

  beforeEach(async () => {
    harness = await createAdminTestApp()
    const [membership] = await harness.db
      .select({ id: orgMembership.id })
      .from(orgMembership)
      .where(eq(orgMembership.userId, await harnessUserId(harness)))
    await harness.db.insert(memberRoleGrant).values({
      id: crypto.randomUUID(),
      orgId: getCurrentOrganizationId(),
      membershipId: membership.id,
      role: 'admin',
      source: 'local',
    })
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const request = (method: string, body?: SetUsageLimitBody) =>
    harness.app.handle(
      new Request('http://localhost/v1/admin/usage-limits', {
        method,
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      }),
    )

  const list = async () => {
    const res = await request('GET')
    expect(res.status).toBe(200)
    return (await res.json()) as UsageLimitList
  }

  const set = async (body: SetUsageLimitBody, status = 204) => {
    const res = await request('PUT', body)
    expect(res.status).toBe(status)
    return res
  }

  const addMember = async (name: string) => {
    const id = crypto.randomUUID()
    await harness.db.insert(user).values({ id, name, email: `${id}@example.com`, emailVerified: true })
    const membership = await addTestMembership(harness.db, id)
    return { userId: id, name, email: `${id}@example.com`, membershipId: membership.id }
  }

  const limitEvents = () =>
    harness.db
      .select({
        targetType: auditEvent.targetType,
        targetId: auditEvent.targetId,
        connectionId: auditEvent.connectionId,
        changes: auditEvent.changes,
      })
      .from(auditEvent)
      .where(eq(auditEvent.action, 'usage_limit.updated'))
      .orderBy(auditEvent.occurredAt)

  it('sets, changes and removes a member limit, recording each change once', async () => {
    const ana = await addMember('Ana')
    const target = { kind: 'member', userId: ana.userId } as const

    await set({ target, monthlyLimitCents: 15_000 })
    await set({ target, monthlyLimitCents: 15_000 })
    expect((await list()).limits).toEqual([
      {
        target: { kind: 'member', userId: ana.userId, name: 'Ana', email: ana.email },
        monthlyLimitCents: 15_000,
        updatedAt: expect.any(String),
      },
    ])

    await set({ target, monthlyLimitCents: 20_000 })
    await set({ target, monthlyLimitCents: null })
    await set({ target, monthlyLimitCents: null })
    expect((await list()).limits).toEqual([])
    expect(await limitEvents()).toEqual([
      {
        targetType: 'user',
        targetId: ana.userId,
        connectionId: null,
        changes: { monthlyLimitCents: { from: null, to: 15_000 } },
      },
      {
        targetType: 'user',
        targetId: ana.userId,
        connectionId: null,
        changes: { monthlyLimitCents: { from: 15_000, to: 20_000 } },
      },
      {
        targetType: 'user',
        targetId: ana.userId,
        connectionId: null,
        changes: { monthlyLimitCents: { from: 20_000, to: null } },
      },
    ])
  })

  it('sets limits on local and SCIM groups by the ids the groups API uses', async () => {
    await seedLocalGroup(harness.db, 'engineering')
    await seedScimConnection(harness.db, 'okta')
    await seedScimGroup(harness.db, 'okta', 'okta-research')

    await set({ target: { kind: 'group', groupId: 'engineering' }, monthlyLimitCents: 20_000 })
    await set({ target: { kind: 'group', groupId: 'okta-research' }, monthlyLimitCents: 30_000 })

    expect((await list()).limits.map(({ target, monthlyLimitCents }) => ({ target, monthlyLimitCents }))).toEqual(
      expect.arrayContaining([
        {
          target: { kind: 'group', groupId: 'engineering', name: 'engineering', source: 'local' },
          monthlyLimitCents: 20_000,
        },
        {
          target: { kind: 'group', groupId: 'okta-research', name: 'okta-research', source: 'scim' },
          monthlyLimitCents: 30_000,
        },
      ]),
    )
    const [scimRow] = await harness.db
      .select()
      .from(orgUsageLimit)
      .where(eq(orgUsageLimit.scimGroupId, 'okta-research'))
    expect(scimRow).toMatchObject({ identityConnectionId: 'okta', localGroupId: null, membershipId: null })
    expect(await limitEvents()).toEqual([
      expect.objectContaining({ targetType: 'local_group', targetId: 'engineering', connectionId: null }),
      expect.objectContaining({ targetType: 'scim_group', targetId: 'okta-research', connectionId: 'okta' }),
    ])
  })

  it('leaves out a limit on a SCIM group whose connection stopped provisioning', async () => {
    await seedScimConnection(harness.db, 'okta')
    await seedScimGroup(harness.db, 'okta', 'okta-research')
    await set({ target: { kind: 'group', groupId: 'okta-research' }, monthlyLimitCents: 30_000 })

    await harness.db.update(identityConnection).set({ status: 'scim_retired' }).where(eq(identityConnection.id, 'okta'))
    expect((await list()).limits).toEqual([])
  })

  it('answers 404 for someone who is not a member and for an unknown group, writing nothing', async () => {
    const outsider = crypto.randomUUID()
    await harness.db.insert(user).values({ id: outsider, name: 'Out', email: `${outsider}@example.com` })

    const member = await set({ target: { kind: 'member', userId: outsider }, monthlyLimitCents: 100 }, 404)
    expect(await member.json()).toMatchObject({ code: 'MEMBER_NOT_FOUND' })
    const group = await set({ target: { kind: 'group', groupId: 'nope' }, monthlyLimitCents: 100 }, 404)
    expect(await group.json()).toMatchObject({ code: 'GROUP_NOT_FOUND' })
    expect(await harness.db.select().from(orgUsageLimit)).toEqual([])
    expect(await limitEvents()).toEqual([])
  })

  it('refuses a limit below a cent, above the maximum or not whole', async () => {
    const ana = await addMember('Ana')
    const target = { kind: 'member', userId: ana.userId } as const
    for (const monthlyLimitCents of [0, 100_000_001, 1.5]) {
      await set({ target, monthlyLimitCents }, 422)
    }
  })
})
