/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgMemberQuota, orgUsageQuota, user } from '@/db/schema'
import { findMembershipId } from '@/identity/admin/groups'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createAdminTestApp, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { addTestMembership, grantTestAdmin } from '@/test-utils/identity'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'

type QuotaInput = Partial<
  Record<string, number | string | boolean | null | { kind: string; userId?: string; groupId?: string }>
>

describe('admin rolling quotas and resets', () => {
  let harness: TestAppHandle
  let userId: string
  const orgId = getCurrentOrganizationId()
  const organization = { kind: 'organization' }

  beforeEach(async () => {
    harness = await createAdminTestApp()
    userId = await harnessUserId(harness)
    await grantTestAdmin(harness.db, userId)
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const call = (method: 'GET' | 'PATCH' | 'POST', body?: QuotaInput) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/usage-${method === 'POST' ? 'resets' : 'quotas'}`, {
        method,
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
  const events = (action: 'usage_quota.updated' | 'usage_quota.reset') =>
    harness.db.select().from(auditEvent).where(eq(auditEvent.action, action))

  it('returns all four settings and audits only changed limits, including those turned off', async () => {
    await setUsageQuotas(harness.db, { registeredFiveHourCents: 25, anonymousSevenDayCents: 6 })
    const patch = {
      registeredFiveHourCents: null,
      anonymousSevenDayCents: 6,
      anonymousFiveHourCents: Number.MAX_SAFE_INTEGER,
    }
    const expected = { ...patch, registeredSevenDayCents: null }
    for (const response of [await call('PATCH', patch), await call('PATCH', patch), await call('GET')]) {
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(expected)
    }
    expect((await call('GET')).headers.get('cache-control')).toBe('private, no-store')
    const changes = await events('usage_quota.updated')
    expect(changes).toMatchObject([{ targetType: 'organization', targetId: orgId, actorId: userId }])
    expect(changes.map((event) => event.changes)).toEqual([
      {
        registeredFiveHourCents: { from: 25, to: null },
        anonymousFiveHourCents: { from: null, to: Number.MAX_SAFE_INTEGER },
      },
    ])
  })

  it('preserves independent concurrent edits', async () => {
    const responses = await Promise.all([
      call('PATCH', { registeredFiveHourCents: 1 }),
      call('PATCH', { registeredSevenDayCents: 3 }),
    ])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(await (await call('GET')).json()).toMatchObject({ registeredFiveHourCents: 1, registeredSevenDayCents: 3 })
    expect(await events('usage_quota.updated')).toHaveLength(2)
  })

  it('rejects empty edits, unknown fields, unsafe amounts and ambiguous reset targets', async () => {
    for (const patch of [
      {},
      { registeredFiveHourCents: 1, extra: true },
      { monthFrom: null },
      ...[0, -1, 0.5, '3', Number.MAX_SAFE_INTEGER + 1].map((anonymousSevenDayCents) => ({ anonymousSevenDayCents })),
    ]) {
      expect((await call('PATCH', patch)).status).toBe(422)
    }
    for (const body of [
      { window: 'all' },
      { target: organization },
      { target: organization, window: 'day' },
      { target: organization, window: '5h', countFrom: 'yesterday' },
      { target: { ...organization, userId }, window: '7d' },
      { target: { kind: 'group', groupId: 'group' }, window: 'month' },
      ...['', 'a\0b', 'a'.repeat(256)].map((userId) => ({ target: { kind: 'member', userId }, window: 'all' })),
    ]) {
      expect((await call('POST', body)).status).toBe(422)
    }
    expect(await events('usage_quota.updated')).toEqual([])
    expect(await events('usage_quota.reset')).toEqual([])
  })

  it('refuses both missing and anonymous members even if an anonymous user has a membership', async () => {
    await harness.db.insert(user).values({ id: 'guest', name: 'Guest', email: 'guest@example.test', isAnonymous: true })
    await addTestMembership(harness.db, 'guest')
    for (const id of ['guest', 'missing']) {
      const response = await call('POST', { target: { kind: 'member', userId: id }, window: '5h' })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ code: 'MEMBER_NOT_FOUND' })
    }
    expect(await harness.db.$count(orgMemberQuota)).toBe(0)
  })

  it('resets a disabled member window without moving its start back or changing other windows', async () => {
    const target = { kind: 'member', userId }
    expect((await call('POST', { target, window: '7d' })).status).toBe(204)
    const [first] = await harness.db.select().from(orgMemberQuota)
    expect(first).toMatchObject({ fiveHourFrom: null, sevenDayFrom: expect.any(Date), monthFrom: null })
    const [event] = await events('usage_quota.reset')
    expect(event).toMatchObject({ targetType: 'user', targetId: userId, actorId: userId })
    expect(event.metadata).toEqual({ window: '7d', countFrom: expect.stringMatching(/Z$/) })
    const future = new Date('2099-01-01T00:00:00Z')
    await harness.db.update(orgMemberQuota).set({ sevenDayFrom: future })
    expect((await call('POST', { target, window: '7d' })).status).toBe(204)
    expect((await call('POST', { target: organization, window: 'all' })).status).toBe(204)
    expect(await harness.db.select().from(orgMemberQuota)).toEqual([{ ...first, sevenDayFrom: future }])
    const [org] = await harness.db.select().from(orgUsageQuota)
    expect(org.monthFrom).toBeInstanceOf(Date)
    expect(org.fiveHourFrom).toEqual(org.monthFrom)
    expect(org.sevenDayFrom).toEqual(org.monthFrom)
    const resets = await events('usage_quota.reset')
    expect(resets).toHaveLength(3)
    expect(resets).toContainEqual(
      expect.objectContaining({
        targetType: 'organization',
        targetId: orgId,
        metadata: { window: 'all', countFrom: expect.any(String) },
      }),
    )
    expect(resets.map((row) => row.metadata)).toContainEqual({ window: '7d', countFrom: '2099-01-01T00:00:00.000000Z' })
  })

  it('uses the latest existing floor for every window and the audit when resetting all limits', async () => {
    const future = new Date('2099-01-01T00:00:00Z')
    const member = { kind: 'member', userId }
    const membershipId = await findMembershipId(harness.db, userId)
    await harness.db.insert(orgMemberQuota).values({ membershipId, fiveHourFrom: future })
    await harness.db.update(orgUsageQuota).set({ fiveHourFrom: future })
    for (const target of [member, organization]) {
      expect((await call('POST', { target, window: 'all' })).status).toBe(204)
    }
    const floors = { fiveHourFrom: future, sevenDayFrom: future, monthFrom: future }
    const [memberQuota] = await harness.db.select().from(orgMemberQuota)
    const [orgQuota] = await harness.db.select().from(orgUsageQuota)
    expect(memberQuota).toEqual({ membershipId, ...floors })
    expect(orgQuota).toEqual({ ...orgQuota, ...floors })
    const resets = await events('usage_quota.reset')
    const metadata = { window: 'all', countFrom: '2099-01-01T00:00:00.000000Z' }
    expect(resets.map((row) => row.metadata)).toEqual([metadata, metadata])
  })

  it('fails closed before public boot, including for a member reset', async () => {
    await harness.db.delete(orgUsageQuota)
    for (const response of [
      await call('GET'),
      await call('PATCH', { anonymousFiveHourCents: 1 }),
      await call('POST', { target: organization, window: 'month' }),
      await call('POST', { target: { kind: 'member', userId }, window: 'month' }),
    ]) {
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ code: 'USAGE_QUOTA_UNAVAILABLE' })
    }
    expect(await harness.db.$count(orgUsageQuota)).toBe(0)
    expect(await harness.db.$count(orgMemberQuota)).toBe(0)
  })

  it('rolls back the edit and reset if the audit insert fails', async () => {
    await harness.db.execute(
      sql`alter table ${auditEvent} add constraint reject_quota check (action not like 'usage_quota.%')`,
    )
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await call('PATCH', { anonymousFiveHourCents: 1 })).status).toBe(500)
      expect((await call('POST', { target: organization, window: '5h' })).status).toBe(500)
    } finally {
      errors.mockRestore()
    }
    expect(await harness.db.select().from(orgUsageQuota)).toMatchObject([
      { anonymousFiveHourCents: null, fiveHourFrom: null },
    ])
  })
})
