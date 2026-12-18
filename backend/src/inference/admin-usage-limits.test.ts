/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, identityConnection, memberRoleGrant, orgMembership, orgUsageLimit, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createAdminTestApp, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection, seedScimGroup } from '@/test-utils/org-groups'
import type { SetMemberUsageLimitsBody, SetUsageLimitBody, UsageLimitPage } from '@shared/admin-api'
import { usageLimitBulkMaxMembers } from '@shared/usage-limits'
import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { and, eq } from 'drizzle-orm'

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
    return (await res.json()) as UsageLimitPage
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

  it('refuses a member or group id holding a NUL, which Postgres text cannot store', async () => {
    await set({ target: { kind: 'member', userId: 'a\u0000b' }, monthlyLimitCents: 100 }, 422)
    await set({ target: { kind: 'group', groupId: 'a\u0000b' }, monthlyLimitCents: 100 }, 422)
    expect(await limitEvents()).toEqual([])
  })

  describe('listing limits', () => {
    const listPage = async (query: string, status = 200) => {
      const res = await harness.app.handle(
        new Request(`http://localhost/v1/admin/usage-limits?${query}`, { headers: authHeaders(harness.bearerToken) }),
      )
      expect(res.status).toBe(status)
      return res.ok ? ((await res.json()) as UsageLimitPage) : null
    }

    const idsOf = (page: UsageLimitPage | null) =>
      page?.limits.map(({ target }) => (target.kind === 'member' ? target.userId : target.groupId)) ?? []

    it('pages one kind newest change first, and keeps to the members asked for', async () => {
      await seedLocalGroup(harness.db, 'engineering')
      await set({ target: { kind: 'group', groupId: 'engineering' }, monthlyLimitCents: 500 })
      const added = []
      for (const name of ['Ana', 'Bruno', 'Carla']) {
        const member = await addMember(name)
        await set({ target: { kind: 'member', userId: member.userId }, monthlyLimitCents: 100 })
        added.push(member.userId)
      }

      const first = await listPage('kind=member&limit=2')
      const second = await listPage(`kind=member&limit=2&cursor=${first?.nextCursor}`)

      expect([...idsOf(first), ...idsOf(second)].sort()).toEqual([...added].sort())
      expect(idsOf(first)).toHaveLength(2)
      expect(second?.nextCursor).toBeNull()
      expect(idsOf(await listPage('kind=group'))).toEqual(['engineering'])
      expect(idsOf(await listPage(`kind=member&userIds=${added[0]},${added[2]}`)).sort()).toEqual(
        [added[0], added[2]].sort(),
      )
    })

    it('refuses a member id filter holding a NUL', async () => {
      await listPage('userIds=a%00b', 422)
    })

    it('refuses a cursor that is not a limits cursor', async () => {
      await listPage('cursor=nope', 400)
    })
  })

  describe('setting member limits in bulk', () => {
    const setMembers = async (body: SetMemberUsageLimitsBody, status = 204) => {
      const res = await harness.app.handle(
        new Request('http://localhost/v1/admin/usage-limits/members', {
          method: 'PUT',
          headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      expect(res.status).toBe(status)
      return res
    }

    const memberLimits = async () =>
      Object.fromEntries(
        (
          await harness.db
            .select({ userId: orgMembership.userId, monthlyLimitCents: orgUsageLimit.monthlyLimitCents })
            .from(orgUsageLimit)
            .innerJoin(orgMembership, eq(orgMembership.id, orgUsageLimit.membershipId))
        ).map(({ userId, monthlyLimitCents }) => [userId, monthlyLimitCents]),
      )

    it('sets several members in one call, skipping one whose limit does not change', async () => {
      const [ana, bo, cy] = [await addMember('Ana'), await addMember('Bo'), await addMember('Cy')]
      await set({ target: { kind: 'member', userId: bo.userId }, monthlyLimitCents: 5_000 })

      await setMembers({ userIds: [ana.userId, bo.userId, cy.userId], monthlyLimitCents: 5_000 })

      expect(await memberLimits()).toEqual({ [ana.userId]: 5_000, [bo.userId]: 5_000, [cy.userId]: 5_000 })
      // One transaction can stamp its events in the same millisecond, so their order is not asserted.
      const events = await limitEvents()
      expect(events).toHaveLength(3)
      expect(events).toEqual(
        expect.arrayContaining(
          [bo, ana, cy].map(({ userId }) => ({
            targetType: 'user',
            targetId: userId,
            connectionId: null,
            changes: { monthlyLimitCents: { from: null, to: 5_000 } },
          })),
        ),
      )
    })

    it('removes each member’s own limit with null, leaving group limits alone', async () => {
      const [ana, bo] = [await addMember('Ana'), await addMember('Bo')]
      await seedLocalGroup(harness.db, 'engineering')
      await set({ target: { kind: 'group', groupId: 'engineering' }, monthlyLimitCents: 20_000 })
      await setMembers({ userIds: [ana.userId, bo.userId], monthlyLimitCents: 7_000 })

      await setMembers({ userIds: [ana.userId, bo.userId], monthlyLimitCents: null })

      expect(await memberLimits()).toEqual({})
      expect(await harness.db.select({ localGroupId: orgUsageLimit.localGroupId }).from(orgUsageLimit)).toEqual([
        { localGroupId: 'engineering' },
      ])
      const events = await limitEvents()
      expect(events).toHaveLength(5)
      expect(events).toEqual(
        expect.arrayContaining(
          [ana, bo].map(({ userId }) =>
            expect.objectContaining({
              targetId: userId,
              changes: { monthlyLimitCents: { from: 7_000, to: null } },
            }),
          ),
        ),
      )
    })

    it('locks members in sorted order, so overlapping calls cannot deadlock, and records each change once', async () => {
      const members = [await addMember('Ana'), await addMember('Bo'), await addMember('Cy')]
      const userIds = members.map(({ userId }) => userId)
      const reversed = [...userIds].sort().reverse()
      const lockedIds: string[] = []
      const client = harness.db.$client as PGlite
      const transaction = client.transaction.bind(client)
      const transactionSpy = spyOn(client, 'transaction').mockImplementation((callback) =>
        transaction((tx) => {
          const query = tx.query.bind(tx)
          spyOn(tx, 'query').mockImplementation((statement, params, options) => {
            if (statement.includes('pg_advisory_xact_lock')) {
              lockedIds.push(String(params?.[0]).split(':').at(-1) ?? '')
            }
            return query(statement, params, options)
          })
          return callback(tx)
        }),
      )

      try {
        await setMembers({ userIds: reversed, monthlyLimitCents: 300 })
      } finally {
        transactionSpy.mockRestore()
      }

      expect(lockedIds).toEqual([...userIds].sort())
      const events = await limitEvents()
      expect(events.map(({ targetId }) => targetId).sort()).toEqual([...userIds].sort())
    })

    it('refuses an id holding a NUL', async () => {
      const ana = await addMember('Ana')
      await setMembers({ userIds: [ana.userId, 'a\u0000b'], monthlyLimitCents: 100 }, 422)
      expect(await harness.db.select().from(orgUsageLimit)).toEqual([])
    })

    it('refuses the whole call when one id is not a member, writing nothing', async () => {
      const ana = await addMember('Ana')
      const outsider = crypto.randomUUID()
      await harness.db.insert(user).values({ id: outsider, name: 'Out', email: `${outsider}@example.com` })

      for (const stranger of [outsider, 'nobody']) {
        const res = await setMembers({ userIds: [ana.userId, stranger], monthlyLimitCents: 100 }, 404)
        expect(await res.json()).toMatchObject({ code: 'MEMBER_NOT_FOUND' })
      }
      expect(await harness.db.select().from(orgUsageLimit)).toEqual([])
      expect(await limitEvents()).toEqual([])
    })

    it('refuses no ids, duplicate ids, more than the cap and an invalid limit', async () => {
      const ana = await addMember('Ana')
      const tooMany = Array.from({ length: usageLimitBulkMaxMembers + 1 }, () => crypto.randomUUID())
      await setMembers({ userIds: [], monthlyLimitCents: 100 }, 422)
      await setMembers({ userIds: [ana.userId, ana.userId], monthlyLimitCents: 100 }, 422)
      await setMembers({ userIds: tooMany, monthlyLimitCents: 100 }, 422)
      await setMembers({ userIds: [ana.userId], monthlyLimitCents: 0 }, 422)
      expect(await harness.db.select().from(orgUsageLimit)).toEqual([])
    })

    it('accepts the cap', async () => {
      const members = await Promise.all(Array.from({ length: usageLimitBulkMaxMembers }, (_, i) => addMember(`M${i}`)))
      await setMembers({ userIds: members.map(({ userId }) => userId), monthlyLimitCents: 100 })
      expect(Object.keys(await memberLimits())).toHaveLength(usageLimitBulkMaxMembers)
    })

    it('refuses a member who is not an admin', async () => {
      const ana = await addMember('Ana')
      await harness.db
        .delete(memberRoleGrant)
        .where(and(eq(memberRoleGrant.orgId, getCurrentOrganizationId()), eq(memberRoleGrant.role, 'admin')))

      const res = await setMembers({ userIds: [ana.userId], monthlyLimitCents: 100 }, 403)
      expect(await res.json()).toEqual({ code: 'ADMIN_REQUIRED' })
      expect(await harness.db.select().from(orgUsageLimit)).toEqual([])
    })
  })
})
