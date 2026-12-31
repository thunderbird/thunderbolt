/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { cliRegistrationPendingDeviceId } from '@/dal/sessions'
import {
  inferenceUsage,
  organization,
  orgMembership,
  orgUsageLimit,
  orgUsageQuota,
  orgUsageRequest,
  session,
  user,
} from '@/db/schema'
import { findMembershipId } from '@/identity/admin/groups'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createUsageRequestRoutes } from '@/inference/usage-requests'
import { createAdminTestApp, createPersonalApiKey, currentSessionId, harnessUserId } from '@/test-utils/admin-app'
import { signTestToken } from '@/test-utils/auth-token'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { centsToNanoUsd, usageWindows } from '@shared/usage-limits'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { Elysia } from 'elysia'

describe('member usage requests', () => {
  let harness: TestAppHandle
  let userId: string
  let membershipId: string
  const orgId = getCurrentOrganizationId()

  beforeEach(async () => {
    harness = await createAdminTestApp()
    userId = await harnessUserId(harness)
    membershipId = await findMembershipId(harness.db, userId)
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const request = (method: string, headers: Record<string, string> = authHeaders(harness.bearerToken), body?: string) =>
    new Request('http://localhost/v1/org/usage-request', { method, headers, body })
  const call = (method: string, headers?: Record<string, string>) => harness.app.handle(request(method, headers))
  const spend = (costNanoUsd: bigint, settled = true) =>
    harness.db.insert(inferenceUsage).values({
      id: crypto.randomUUID(),
      userId,
      costNanoUsd,
      settled,
      provider: 'openai',
      model: 'model',
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    })

  it('refuses missing sessions, personal keys and CLI grants on both routes', async () => {
    const { key } = await createPersonalApiKey(harness, 'Usage')
    await harness.db
      .update(session)
      .set({ deviceId: cliRegistrationPendingDeviceId })
      .where(eq(session.id, await currentSessionId(harness)))
    for (const method of ['GET', 'POST']) {
      expect((await call(method, {})).status).toBe(401)
      const token = await call(method, { 'x-api-key': key })
      expect(token.status).toBe(403)
      expect(await token.json()).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
      const cli = await call(method)
      expect(cli.status).toBe(403)
      expect(await cli.json()).toEqual({ code: 'INTERACTIVE_SESSION_REQUIRED' })
    }
  })

  it('requires a non-anonymous member with live access', async () => {
    await harness.db.insert(user).values({ id: 'guest', name: 'Guest', email: 'guest@example.test', isAnonymous: true })
    await harness.db.insert(session).values({
      id: 'guest-session',
      token: 'guest-token',
      userId: 'guest',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, membershipId))
    for (const method of ['GET', 'POST']) {
      const guest = await call(method, authHeaders(signTestToken('guest-token')))
      expect(guest.status).toBe(403)
      expect(await guest.json()).toEqual({ code: 'MEMBER_REQUIRED' })
      expect((await call(method)).status).toBe(401)
    }
    expect(await harness.db.$count(orgUsageRequest)).toBe(0)
  })

  it("ignores another organization's pending request for the same user", async () => {
    await harness.db.insert(organization).values({ id: 'other', name: 'Other', slug: 'other' })
    await harness.db.insert(orgMembership).values({ id: 'foreign', userId, orgId: 'other' })
    await harness.db.insert(orgUsageRequest).values({
      id: 'theirs',
      orgId: 'other',
      membershipId: 'foreign',
      window: 'month',
    })
    expect(await (await call('GET')).json()).toEqual({ status: 'unavailable' })
    expect((await call('POST')).status).toBe(409)
    expect(await harness.db.$count(orgUsageRequest)).toBe(1)
  })

  it('rejects a supplied target and window and returns no quota details', async () => {
    await setUsageQuotas(harness.db, { registeredFiveHourCents: 1 })
    await spend(centsToNanoUsd(1))
    const spoof = request(
      'POST',
      { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
      JSON.stringify({ userId: 'someone', window: 'month' }),
    )
    expect((await harness.app.handle(spoof)).status).toBe(422)
    const response = await call('GET')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ status: 'available' })
    await setUsageQuotas(harness.db, { registeredFiveHourCents: null })
    expect((await call('POST')).status).toBe(409)
    expect(await harness.db.$count(orgUsageRequest)).toBe(0)
  })

  it.each(usageWindows)('selects %s as the first exhausted window even when meters are hidden', async (window) => {
    await setUsageQuotas(harness.db, { registeredFiveHourCents: window === '7d' ? 3 : 2, registeredSevenDayCents: 2 })
    if (window === 'month') {
      await harness.db.insert(orgUsageLimit).values({ id: 'limit', orgId, membershipId, monthlyLimitCents: 2 })
    }
    await spend(centsToNanoUsd(2) - 1n)
    expect(await (await call('GET')).json()).toEqual({ status: 'unavailable' })
    const refused = await call('POST')
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ code: 'USAGE_LIMIT_NOT_REACHED' })
    await spend(1n)
    expect(await (await call('GET')).json()).toEqual({ status: 'available' })
    expect((await call('POST')).status).toBe(204)
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([{ membershipId, orgId, window }])
    await harness.db
      .update(orgUsageQuota)
      .set({ monthFrom: new Date(), fiveHourFrom: new Date(), sevenDayFrom: new Date() })
    expect(await (await call('GET')).json()).toEqual({ status: 'pending' })
    expect((await call('POST')).status).toBe(204)
    expect(await harness.db.$count(orgUsageRequest)).toBe(1)
  })

  it('ignores a live hold until it settles, even when it fills every window', async () => {
    await setUsageQuotas(harness.db, { registeredFiveHourCents: 2, registeredSevenDayCents: 2 })
    await harness.db.insert(orgUsageLimit).values({ id: 'limit', orgId, membershipId, monthlyLimitCents: 2 })
    await spend(centsToNanoUsd(1))
    await spend(centsToNanoUsd(1), false)
    expect(await (await call('GET')).json()).toEqual({ status: 'unavailable' })
    const response = await call('POST')
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ code: 'USAGE_LIMIT_NOT_REACHED' })
    expect(await harness.db.$count(orgUsageRequest)).toBe(0)

    await harness.db.update(inferenceUsage).set({ settled: true }).where(eq(inferenceUsage.userId, userId))
    expect(await (await call('GET')).json()).toEqual({ status: 'available' })
  })

  it('counts abandoned holds and selects a window exhausted independently of a live hold', async () => {
    await setUsageQuotas(harness.db, { registeredFiveHourCents: 1, registeredSevenDayCents: 1 })
    await spend(centsToNanoUsd(1), false)
    await harness.db
      .update(inferenceUsage)
      .set({ createdAt: sql`now() - interval '6 hours'` })
      .where(eq(inferenceUsage.userId, userId))
    await spend(centsToNanoUsd(1), false)
    expect((await call('POST')).status).toBe(204)
    expect(await harness.db.select().from(orgUsageRequest)).toMatchObject([{ window: '7d' }])
  })

  it('answers concurrent submissions and retries without waiting for the one notification batch', async () => {
    await setUsageQuotas(harness.db, { registeredFiveHourCents: 1 })
    await spend(centsToNanoUsd(2))
    const delivery = Promise.withResolvers<void>()
    const notify = mock(() => delivery.promise)
    const app = new Elysia({ prefix: '/v1' }).use(createUsageRequestRoutes(createAuth(harness.db), harness.db, notify))
    const post = () => app.handle(request('POST', { ...authHeaders(harness.bearerToken), 'X-App-Language': 'de' }))
    try {
      const responses = await Promise.all([post(), post()])
      expect(responses.map((response) => response.status)).toEqual([204, 204])
      expect((await post()).status).toBe(204)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(harness.db, harness.email, 'de')
      expect(await harness.db.$count(orgUsageRequest)).toBe(1)
    } finally {
      delivery.resolve()
    }
  })

  it('allows a new request after dismissal and retains the old decision', async () => {
    await grantTestAdmin(harness.db, userId)
    await setUsageQuotas(harness.db, { registeredSevenDayCents: 1 })
    await spend(centsToNanoUsd(1))
    expect((await call('POST')).status).toBe(204)
    const [first] = await harness.db.select().from(orgUsageRequest)
    const dismissed = await harness.app.handle(
      new Request(`http://localhost/v1/admin/usage-requests/${first.id}/resolve`, {
        method: 'POST',
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'dismiss' }),
      }),
    )
    expect(dismissed.status).toBe(204)
    expect(await (await call('GET')).json()).toEqual({ status: 'available' })
    expect((await call('POST')).status).toBe(204)
    expect(await harness.db.$count(orgUsageRequest)).toBe(2)
    expect(await harness.db.select().from(orgUsageRequest).where(eq(orgUsageRequest.id, first.id))).toMatchObject([
      { resolution: 'dismiss', resolvedBy: userId, raisedToCents: null },
    ])
  })

  it('fails closed when quotas have not been initialized', async () => {
    await harness.db.delete(orgUsageQuota)
    for (const method of ['GET', 'POST']) {
      const response = await call(method)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ code: 'USAGE_QUOTA_UNAVAILABLE' })
    }
  })
})
