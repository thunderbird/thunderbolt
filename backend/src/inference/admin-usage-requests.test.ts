/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  auditEvent,
  inferenceUsage,
  membershipSource,
  organization,
  orgMemberQuota,
  orgMembership,
  orgUsageLimit,
  orgUsageQuota,
  orgUsageRequest,
  user,
} from '@/db/schema'
import { findMembershipId } from '@/identity/admin/groups'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createAdminTestApp, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin, insertTestUsers } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection } from '@/test-utils/org-groups'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import type { Page, UsageRequest } from '@shared/admin-api'
import { centsToNanoUsd, usageLimitMaxCents, type UsageWindow } from '@shared/usage-limits'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'

type DecisionInput = { action: string; limitCents?: number | string; userId?: string }

describe('admin usage requests', () => {
  let harness: TestAppHandle
  let actorId: string
  let membershipId: string
  const orgId = getCurrentOrganizationId()
  const member = { id: 'member', name: 'Member', email: 'member@example.test' }

  beforeEach(async () => {
    harness = await createAdminTestApp()
    actorId = await harnessUserId(harness)
    await grantTestAdmin(harness.db, actorId)
    await insertTestUsers(harness.db, member)
    membershipId = await findMembershipId(harness.db, member.id)
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const list = (query = '') =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/usage-requests${query}`, { headers: authHeaders(harness.bearerToken) }),
    )
  const resolve = (body: DecisionInput, id = 'request') =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/usage-requests/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
      }),
    )
  const open = (window: UsageWindow) =>
    harness.db.insert(orgUsageRequest).values({ id: 'request', orgId, membershipId, window })
  const events = (action: 'usage_request.resolved' | 'usage_limit.updated' | 'usage_quota.reset') =>
    harness.db.select().from(auditEvent).where(eq(auditEvent.action, action))
  const monthly = async () => {
    await open('month')
    await seedLocalGroup(harness.db, 'team', [membershipId, await findMembershipId(harness.db, actorId)])
    await harness.db
      .insert(orgUsageLimit)
      .values({ id: 'group-limit', orgId, localGroupId: 'team', monthlyLimitCents: 5 })
    await harness.db.insert(inferenceUsage).values({
      id: 'turn',
      provider: 'agent',
      model: 'agent',
      userId: member.id,
      costNanoUsd: centsToNanoUsd(6),
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    })
  }

  it('pages tied timestamps by id, excludes closed and foreign rows, and rejects bad cursors', async () => {
    await open('5h')
    const admin = await findMembershipId(harness.db, actorId)
    await harness.db.insert(organization).values({ id: 'other', name: 'Other', slug: 'other' })
    await harness.db.insert(orgMembership).values({ id: 'foreign', orgId: 'other', userId: member.id })
    await harness.db.insert(orgUsageRequest).values([
      { id: 'another', orgId, membershipId: admin, window: '7d' },
      { id: 'closed', orgId, membershipId, window: 'month', resolvedAt: new Date(), resolution: 'dismiss' },
      { id: 'foreign', orgId: 'other', membershipId: 'foreign', window: 'month' },
      { id: 'mismatch', orgId, membershipId: 'foreign', window: 'month' },
    ])
    const response = await list('?limit=1')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const first: Page<UsageRequest> = await response.json()
    expect(first.items).toEqual([{ id: 'request', member, window: '5h', createdAt: expect.stringMatching(/Z$/) }])
    expect(first.nextCursor).toBeTruthy()
    const next = await list(`?limit=1&cursor=${first.nextCursor}`)
    expect(await next.json()).toMatchObject({ items: [{ id: 'another', member: { id: actorId } }], nextCursor: null })
    expect((await list('?limit=101')).status).toBe(422)
    const bad = await list('?cursor=invalid')
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ code: 'INVALID_CURSOR' })
    for (const id of ['unknown', 'foreign', 'mismatch']) {
      const missing = await resolve({ action: 'dismiss' }, id)
      expect(missing.status).toBe(404)
      expect(await missing.json()).toMatchObject({ code: 'USAGE_REQUEST_NOT_FOUND' })
    }
  })

  it("raises the member's limit above counted spend and leaves the group limit unchanged", async () => {
    await monthly()
    const response = await resolve({ action: 'raise', limitCents: 7 })
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(await harness.db.select().from(orgUsageLimit)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ membershipId, monthlyLimitCents: 7, updatedBy: actorId }),
        expect.objectContaining({ localGroupId: 'team', monthlyLimitCents: 5 }),
      ]),
    )
    expect(await harness.db.$count(orgUsageLimit)).toBe(2)
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([
      {
        resolution: 'raise',
        raisedToCents: 7,
        resolvedBy: actorId,
        resolvedAt: expect.any(Date),
      },
    ])
    expect(await events('usage_limit.updated')).toMatchObject([
      { changes: { monthlyLimitCents: { from: null, to: 7 } } },
    ])
    expect(await events('usage_request.resolved')).toMatchObject([
      {
        actorId,
        targetId: member.id,
        targetType: 'user',
        metadata: { usageRequestId: 'request', window: 'month', action: 'raise' },
        changes: { limitCents: { from: 5, to: 7 } },
      },
    ])
    expect(await (await list()).json()).toEqual({ items: [], nextCursor: null })
  })

  it('rejects malformed decisions, mismatches and raises past the monthly maximum without closing the request', async () => {
    await monthly()
    for (const body of [
      { action: 'cancel' },
      { action: 'raise' },
      { action: 'dismiss', userId: actorId },
      { action: 'dismiss', limitCents: 1 },
      { action: 'reset', limitCents: 2 },
      ...[0, -1, 1.1, '8', Number.MAX_SAFE_INTEGER + 1].map((limitCents) => ({ action: 'raise', limitCents })),
    ]) {
      expect((await resolve(body)).status).toBe(422)
    }
    for (const body of [{ action: 'reset' }, { action: 'raise', limitCents: usageLimitMaxCents + 1 }]) {
      const response = await resolve(body)
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'ORG_INVALID_REQUEST' })
    }
    expect(await events('usage_request.resolved')).toEqual([])
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([{ resolvedAt: null }])
  })

  it('refuses a stale raise when spend, the effective limit or membership changed', async () => {
    await monthly()
    const stale = async (limitCents: number) => {
      const response = await resolve({ action: 'raise', limitCents })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'USAGE_LIMIT_CHANGED' })
    }
    await stale(5)
    await stale(6)
    await harness.db.update(orgUsageLimit).set({ monthlyLimitCents: 7 })
    await stale(8)
    await harness.db.delete(orgUsageLimit)
    await stale(8)
    await harness.db.insert(orgUsageLimit).values({ id: 'personal', orgId, membershipId, monthlyLimitCents: 5 })
    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, membershipId))
    await stale(8)
    expect(await events('usage_limit.updated')).toEqual([])
    expect(await events('usage_request.resolved')).toEqual([])
    expect((await resolve({ action: 'dismiss' })).status).toBe(204)
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([
      { resolution: 'dismiss', raisedToCents: null },
    ])
  })

  it.each(['5h', '7d'] as const)('resets only %s even after usage drops below the limit', async (window) => {
    await open(window)
    await setUsageQuotas(harness.db, { registeredFiveHourCents: 50, registeredSevenDayCents: 90 })
    const mismatch = await resolve({ action: 'raise', limitCents: 100 })
    expect(mismatch.status).toBe(422)
    expect(await mismatch.json()).toMatchObject({ code: 'ORG_INVALID_REQUEST' })
    expect((await resolve({ action: 'reset' })).status).toBe(204)
    expect(await harness.db.select().from(orgMemberQuota)).toEqual([
      {
        membershipId,
        fiveHourFrom: window === '5h' ? expect.any(Date) : null,
        sevenDayFrom: window === '7d' ? expect.any(Date) : null,
        monthFrom: null,
      },
    ])
    expect(await harness.db.select().from(orgUsageQuota)).toMatchObject([
      {
        registeredFiveHourCents: 50,
        registeredSevenDayCents: 90,
        fiveHourFrom: null,
        sevenDayFrom: null,
      },
    ])
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([
      { resolution: 'reset', raisedToCents: null },
    ])
    expect(await events('usage_quota.reset')).toMatchObject([
      { targetId: member.id, metadata: { window, countFrom: expect.any(String) } },
    ])
    expect(await events('usage_request.resolved')).toMatchObject([
      {
        actorId,
        targetId: member.id,
        metadata: { usageRequestId: 'request', window, action: 'reset' },
        changes: null,
      },
    ])
    expect(await harness.db.$count(orgUsageLimit)).toBe(0)
  })

  it('refuses a reset for a blocked or anonymous requester but permits dismissal', async () => {
    await open('7d')
    await harness.db.update(user).set({ isAnonymous: true }).where(eq(user.id, member.id))
    expect((await resolve({ action: 'reset' })).status).toBe(409)
    await harness.db.update(user).set({ isAnonymous: false }).where(eq(user.id, member.id))
    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, membershipId))
    const response = await resolve({ action: 'reset' })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'USAGE_LIMIT_CHANGED' })
    expect((await resolve({ action: 'dismiss' })).status).toBe(204)
    expect(await harness.db.$count(orgMemberQuota)).toBe(0)
    expect(await events('usage_request.resolved')).toMatchObject([{ metadata: { action: 'dismiss' } }])
  })

  it.each(['reset', 'raise'])('refuses to %s for a deprovisioned requester without a local block', async (action) => {
    if (action === 'raise') {
      await monthly()
    } else {
      await open('5h')
    }
    await seedScimConnection(harness.db, 'directory')
    await harness.db.insert(membershipSource).values({
      id: 'suspended',
      orgId,
      membershipId,
      kind: 'scim',
      identityConnectionId: 'directory',
      status: 'suspended',
    })

    const response = await resolve(action === 'raise' ? { action, limitCents: 7 } : { action })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'USAGE_LIMIT_CHANGED' })
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([{ resolvedAt: null }])
    expect(await harness.db.$count(orgMemberQuota)).toBe(0)
    expect(await events('usage_quota.reset')).toEqual([])
    expect(await events('usage_limit.updated')).toEqual([])
    expect(await events('usage_request.resolved')).toEqual([])
    expect((await resolve({ action: 'dismiss' })).status).toBe(204)
  })

  it('lets only one simultaneous decision change a limit', async () => {
    await monthly()
    const responses = await Promise.all([7, 8].map((limitCents) => resolve({ action: 'raise', limitCents })))
    expect(responses.map((response) => response.status).sort()).toEqual([204, 409])
    const loser = responses.find((response) => response.status === 409)
    expect(await loser?.json()).toMatchObject({ code: 'USAGE_REQUEST_RESOLVED' })
    expect(await events('usage_limit.updated')).toHaveLength(1)
    expect(await events('usage_request.resolved')).toHaveLength(1)
  })

  it('rolls back the override, decision and both events if the final audit insert fails', async () => {
    await monthly()
    await harness.db.execute(
      sql`alter table ${auditEvent} add constraint reject_resolution check (action <> 'usage_request.resolved')`,
    )
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await resolve({ action: 'raise', limitCents: 7 })).status).toBe(500)
    } finally {
      errors.mockRestore()
    }
    expect(await harness.db.$count(orgUsageLimit)).toBe(1)
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([{ resolvedAt: null, resolution: null }])
    expect(await events('usage_limit.updated')).toEqual([])
    expect(await events('usage_request.resolved')).toEqual([])
  })
})
