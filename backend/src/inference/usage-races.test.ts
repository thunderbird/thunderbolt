/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import {
  auditEvent,
  inferencePrices,
  inferenceUsage,
  orgMemberQuota,
  orgMembership,
  orgUsageLimit,
  orgUsageQuota,
  orgUsageRequest,
} from '@/db/schema'
import { findMembershipId } from '@/identity/admin/groups'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createAdminTestApp, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { seedLocalGroup } from '@/test-utils/org-groups'
import { createPostgresTestDb, holdInTransaction, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import type { ResetUsageQuotaBody, ResolveUsageRequestBody, UsageQuotaSettings } from '@shared/admin-api'
import { centsToNanoUsd } from '@shared/usage-limits'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { checkManagedInferenceAdmission, lockInferenceQuota } from './usage-ledger'
import { createUsageRequestRoutes } from './usage-requests'

describe.skipIf(!postgresTestUrl)('concurrent quota changes on Postgres', () => {
  let close: (() => Promise<void>) | undefined
  let db: TestAppHandle['db']
  let harness: TestAppHandle
  let userId: string
  let membershipId: string
  const orgId = getCurrentOrganizationId()

  beforeEach(async () => {
    ;({ db, close } = await createPostgresTestDb())
    await setUsageQuotas(db, { registeredFiveHourCents: 1 })
    harness = await createAdminTestApp({ database: db })
    userId = await harnessUserId(harness)
    membershipId = await findMembershipId(db, userId)
    await grantTestAdmin(db, userId)
  }, 60_000)

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  const admin = (path: string, body: Partial<UsageQuotaSettings> | ResetUsageQuotaBody | ResolveUsageRequestBody) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/usage-${path}`, {
        method: path === 'quotas' ? 'PATCH' : 'POST',
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )

  /** Hold the contested row until both requests are blocked on separate connections. */
  const race = async (
    table: typeof orgUsageQuota | typeof orgMemberQuota | typeof orgUsageRequest,
    first: () => Promise<Response>,
    second: () => Promise<Response>,
  ) => {
    const held = holdInTransaction(db, (tx) => tx.execute(sql`select * from ${table} for update`))
    await held.locked
    try {
      const a = first()
      await waitForLockWaiters(db, 1)
      const b = second()
      await waitForLockWaiters(db, 2)
      return Promise.all([a, b])
    } finally {
      held.release()
      await held.done
    }
  }

  it('audits only one change when two admins apply the same edit', async () => {
    const patch = () => admin('quotas', { registeredFiveHourCents: 2 })
    const responses = await race(orgUsageQuota, patch, patch)
    expect(responses.map(({ status }) => status)).toEqual([200, 200])
    const events = await db.select().from(auditEvent).where(eq(auditEvent.action, 'usage_quota.updated'))
    expect(events.map(({ changes }) => changes)).toEqual([{ registeredFiveHourCents: { from: 1, to: 2 } }])
  })

  it('allows only one admin to resolve the same request', async () => {
    await db.insert(orgUsageRequest).values({ id: 'req', orgId, membershipId, window: '5h' })
    const dismiss = () => admin('requests/req/resolve', { action: 'dismiss' })
    const responses = await race(orgUsageRequest, dismiss, dismiss)
    expect(responses.map(({ status }) => status).sort()).toEqual([204, 409])
    const loser = responses.find(({ status }) => status === 409)
    expect(await loser?.json()).toMatchObject({ code: 'USAGE_REQUEST_RESOLVED' })
    expect(await db.$count(auditEvent, eq(auditEvent.action, 'usage_request.resolved'))).toBe(1)
  })

  const spend = (id = 'turn', createdAt = sql`statement_timestamp()`) =>
    db.insert(inferenceUsage).values({
      id,
      createdAt,
      userId,
      provider: 'openai',
      model: 'model',
      costNanoUsd: centsToNanoUsd(1),
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    })
  const memberRequests = () => {
    const notify = mock(async () => {})
    const app = new Elysia({ prefix: '/v1' }).use(createUsageRequestRoutes(createAuth(db), db, notify))
    const post = () =>
      app.handle(
        new Request('http://localhost/v1/org/usage-request', {
          method: 'POST',
          headers: authHeaders(harness.bearerToken),
        }),
      )
    return { post, notify }
  }

  /** Commit a change after the request starts waiting, before it can take the admission lock. */
  const whileQueued = async <T>(start: () => Promise<T>, change: () => Promise<void>) => {
    const held = holdInTransaction(db, (tx) => lockInferenceQuota(tx, userId))
    await held.locked
    try {
      const result = start()
      await waitForLockWaiters(db, 1)
      await change()
      return result
    } finally {
      held.release()
      await held.done
    }
  }

  const block = async () => {
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, membershipId))
  }

  it('refuses a submission if the member lost access while waiting', async () => {
    const { post, notify } = memberRequests()
    const response = await whileQueued(post, async () => {
      await block()
      await spend()
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
    expect(await db.$count(orgUsageRequest)).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('uses the group limit that applies after waiting', async () => {
    await spend()
    const { post } = memberRequests()
    const response = await whileQueued(post, async () => {
      await seedLocalGroup(db, 'team', [membershipId])
      await db.insert(orgUsageLimit).values({ id: 'limit', orgId, localGroupId: 'team', monthlyLimitCents: 1 })
    })
    expect(response.status).toBe(204)
    expect(await db.select().from(orgUsageRequest)).toMatchObject([{ window: 'month' }])
  })

  it.each(['reset', 'raise'] as const)('refuses a queued %s if the requester lost access', async (action) => {
    const window = action === 'reset' ? '5h' : 'month'
    await db.insert(orgUsageRequest).values({ id: 'req', orgId, membershipId, window })
    await db.insert(orgUsageLimit).values({ id: 'limit', orgId, membershipId, monthlyLimitCents: 1 })
    await spend()
    const resolve = () => admin('requests/req/resolve', action === 'reset' ? { action } : { action, limitCents: 2 })
    const response = await whileQueued(resolve, block)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'USAGE_LIMIT_CHANGED' })
    expect(await db.select().from(orgUsageRequest)).toMatchObject([{ resolution: null }])
    expect(await db.$count(orgMemberQuota)).toBe(0)
    expect(await db.select().from(orgUsageLimit)).toMatchObject([{ monthlyLimitCents: 1 }])
  })

  it('admits a turn when charges expire during the lock wait', async () => {
    await setUsageQuotas(db, { registeredSevenDayCents: 2 })
    const model = { provider: 'openai', model: 'model' } as const
    await db.insert(inferencePrices).values({ ...model, inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 1n })
    const hold = { id: 'next', maxCostNanoUsd: () => 1n }
    const admit = () => checkManagedInferenceAdmission(db, model, userId, false, hold, async () => null)
    const result = await whileQueued(admit, async () => {
      // Both cutoffs fall between the admission transaction's start and its spend query.
      await spend('hourly', sql`statement_timestamp() - interval '5 hours'`)
      await spend('weekly', sql`statement_timestamp() - interval '168 hours'`)
    })
    expect(result.outcome).toBe('allowed')
  })

  it.each(['resolution', 'direct reset'])('rechecks spend after a concurrent %s', async (kind) => {
    await db.insert(orgMemberQuota).values({ membershipId })
    await spend()
    const { post, notify } = memberRequests()
    if (kind === 'resolution') {
      expect((await post()).status).toBe(204)
    }
    const [request] = await db.select().from(orgUsageRequest)
    const reset = () =>
      request
        ? admin(`requests/${request.id}/resolve`, { action: 'reset' })
        : admin('resets', { target: { kind: 'member', userId }, window: '5h' })
    // The reset holds the user's advisory lock while it waits to update the member row.
    const [decision, submission] = await race(orgMemberQuota, reset, post)
    expect(decision.status).toBe(204)
    expect(submission.status).toBe(409)
    expect(await submission.json()).toEqual({ code: 'USAGE_LIMIT_NOT_REACHED' })
    expect(await db.select({ resolution: orgUsageRequest.resolution }).from(orgUsageRequest)).toEqual(
      kind === 'resolution' ? [{ resolution: 'reset' }] : [],
    )
    expect(notify).toHaveBeenCalledTimes(kind === 'resolution' ? 1 : 0)
  })
})
