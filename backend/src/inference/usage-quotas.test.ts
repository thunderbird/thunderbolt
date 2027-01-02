/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  auditEvent,
  organization,
  orgMemberQuota,
  orgMembership,
  orgUsageQuota,
  orgUsageRequest,
  user,
} from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { ensureImplicitOrganization } from '@/identity/organization'
import { initializeOrganization } from '@/index'
import { createIsolatedTestDb, createTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { addTestMembership } from '@/test-utils/identity'
import { migrationsFolder, migrationsUpTo, upgradeTestDatabases } from '@/test-utils/migrations'
import { createPostgresTestDb, holdInTransaction, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { rm } from 'fs/promises'
import journal from '../../drizzle/meta/_journal.json'
import { getUsageQuotaSettings } from './usage-quotas'

const orgId = getCurrentOrganizationId()
const account = { id: 'existing', name: 'Member', email: 'member@example.com' }
const off = {
  anonymousFiveHourCents: null,
  anonymousSevenDayCents: null,
  registeredFiveHourCents: null,
  registeredSevenDayCents: null,
}
const defaults = {
  anonymousFiveHourCents: 10,
  anonymousSevenDayCents: 60,
  registeredFiveHourCents: 1500,
  registeredSevenDayCents: 7500,
}
const overrides = {
  INFERENCE_QUOTA_ANONYMOUS_5H_CENTS: '11',
  INFERENCE_QUOTA_ANONYMOUS_7D_CENTS: '61',
  INFERENCE_QUOTA_REGISTERED_5H_CENTS: '1501',
  INFERENCE_QUOTA_REGISTERED_7D_CENTS: '7501',
}

it('starts with limits off and changes only the test limits specified', async () => {
  const { db, cleanup } = await createTestDb()
  try {
    expect(await getUsageQuotaSettings(db)).toEqual(off)
    await setUsageQuotas(db, { registeredFiveHourCents: 1 })
    await setUsageQuotas(db, { anonymousSevenDayCents: 2 })
    expect(await getUsageQuotaSettings(db)).toEqual({ ...off, registeredFiveHourCents: 1, anonymousSevenDayCents: 2 })
  } finally {
    await cleanup()
  }
})

describe('seedUsageQuotas', () => {
  let isolated: IsolatedTestDb
  let db: IsolatedTestDb['db']

  beforeAll(async () => {
    isolated = await createIsolatedTestDb({ withUsageQuotas: false })
    db = isolated.db
  }, 60_000)

  afterEach(async () => {
    await db.delete(orgUsageQuota)
    await db.delete(user)
  })

  afterAll(async () => {
    await isolated.close()
  })

  it('keeps limits off on a new deployment, even after the first sign-in', async () => {
    await db.delete(organization)
    expect(await getUsageQuotaSettings(db)).toBeNull()
    await initializeOrganization(db, {})
    expect(await getUsageQuotaSettings(db)).toEqual(off)
    await db.insert(user).values(account)
    await initializeOrganization(db, overrides)
    expect(await getUsageQuotaSettings(db)).toEqual(off)
  })

  it('imports limits for an existing organization even after the last user is gone', async () => {
    await initializeOrganization(db, {})
    expect(await getUsageQuotaSettings(db)).toEqual(defaults)
  })

  it('imports a configured limit and the other defaults without an organization or users', async () => {
    await db.delete(organization)
    await initializeOrganization(db, { INFERENCE_QUOTA_ANONYMOUS_5H_CENTS: '11' })
    expect(await getUsageQuotaSettings(db)).toEqual({ ...defaults, anonymousFiveHourCents: 11 })
  })

  it('imports all four overrides for an anonymous-only deployment without recording an admin edit', async () => {
    await db.delete(organization)
    await db.insert(user).values({ ...account, isAnonymous: true })
    await initializeOrganization(db, overrides)
    expect(await getUsageQuotaSettings(db)).toEqual({
      anonymousFiveHourCents: 11,
      anonymousSevenDayCents: 61,
      registeredFiveHourCents: 1501,
      registeredSevenDayCents: 7501,
    })
    expect(await db.select().from(auditEvent)).toEqual([])
  })

  it('defaults missing limits individually and preserves the largest safe cent value', async () => {
    await db.insert(user).values(account)
    await initializeOrganization(db, { INFERENCE_QUOTA_REGISTERED_5H_CENTS: String(Number.MAX_SAFE_INTEGER) })
    expect(await getUsageQuotaSettings(db)).toEqual({ ...defaults, registeredFiveHourCents: Number.MAX_SAFE_INTEGER })
  })

  it.each(Object.keys(overrides))('rolls back a bad %s and allows a corrected retry', async (key) => {
    await db.delete(organization)
    for (const value of ['', '0', '-1', '1.5', 'invalid', '9007199254740992']) {
      await expect(initializeOrganization(db, { [key]: value, SECRET: 'private' })).rejects.toThrow(
        new Error(`Invalid ${key}: expected a positive safe integer in cents`),
      )
      expect(await getUsageQuotaSettings(db)).toBeNull()
    }
    await db.insert(user).values({ ...account, isAnonymous: true })
    await initializeOrganization(db, {})
    expect(await getUsageQuotaSettings(db)).toEqual(defaults)
  })

  it('preserves edits, disabled limits and reset times without parsing the old values again', async () => {
    await db.insert(user).values(account)
    await initializeOrganization(db, {})
    await setUsageQuotas(db, { registeredSevenDayCents: 42 })
    await initializeOrganization(db, overrides)
    expect(await getUsageQuotaSettings(db)).toEqual({ ...defaults, registeredSevenDayCents: 42 })

    const monthFrom = new Date('2026-01-01T01:00:00Z')
    await db.update(orgUsageQuota).set({ monthFrom }).where(eq(orgUsageQuota.orgId, orgId))
    await setUsageQuotas(db, off)
    await initializeOrganization(db, { INFERENCE_QUOTA_REGISTERED_7D_CENTS: 'invalid' })
    expect(await getUsageQuotaSettings(db)).toEqual(off)
    expect(await db.select().from(orgUsageQuota)).toMatchObject([{ orgId, monthFrom }])
  })
})

describe.skipIf(!postgresTestUrl)('quota initialization on Postgres', () => {
  it('keeps all limits off when two workers start a new deployment', async () => {
    const { db, close } = await createPostgresTestDb()
    try {
      await db.delete(organization)
      // Pause the quota insert without wrapping either worker in an extra transaction.
      const held = holdInTransaction(db, (tx) => tx.execute(sql`lock table ${orgUsageQuota} in share mode`))
      await held.locked
      const workers = [initializeOrganization(db, {})]
      try {
        await waitForLockWaiters(db, 1)
        workers.push(initializeOrganization(db, {}))
        await waitForLockWaiters(db, 2)
        expect(await db.select().from(organization)).toEqual([])
      } finally {
        held.release()
        await Promise.all([held.done, ...workers])
      }
      expect(await getUsageQuotaSettings(db)).toEqual(off)
    } finally {
      await close()
    }
  }, 60_000)

  it('makes a second worker wait for the complete first import', async () => {
    const { db, close } = await createPostgresTestDb()
    try {
      await db.insert(user).values(account)
      const first = holdInTransaction(db, (tx) => initializeOrganization(tx, {}))
      await first.locked
      const second = initializeOrganization(db, overrides)
      try {
        await waitForLockWaiters(db, 1)
        expect(await getUsageQuotaSettings(db)).toBeNull()
      } finally {
        first.release()
        await Promise.all([first.done, second])
      }
      expect(await getUsageQuotaSettings(db)).toEqual(defaults)
    } finally {
      await close()
    }
  }, 60_000)
})

it('registers the quota migration immediately after the monthly limit migration', () => {
  const previous = journal.entries.findIndex(({ tag }) => tag === '0052_org-usage-limit')
  const next = journal.entries[previous + 1]
  expect(next).toMatchObject({ idx: 53, tag: '0053_usage-quotas' })
  expect(next.when).toBeGreaterThan(journal.entries[previous].when)
})

describe.each(upgradeTestDatabases)('quota migration on $name', ({ skip, open }) => {
  it.skipIf(skip)(
    'upgrades existing members and enforces quota and request constraints',
    async () => {
      const previous = await migrationsUpTo('0052_org-usage-limit')
      const database = await open()
      const { db } = database
      try {
        await database.migrate(previous)
        await ensureImplicitOrganization(db)
        await db.insert(user).values(account)
        const { id: membershipId } = await addTestMembership(db, account.id)
        await database.migrate(migrationsFolder)
        expect(await getUsageQuotaSettings(db)).toBeNull()
        await initializeOrganization(db, {})
        expect(await getUsageQuotaSettings(db)).toEqual(defaults)

        await expect(setUsageQuotas(db, { anonymousFiveHourCents: 0 })).rejects.toMatchObject({
          cause: { code: '23514' },
        })
        await expect(db.insert(orgUsageQuota).values({ orgId: 'missing' }).execute()).rejects.toMatchObject({
          cause: { code: '23503' },
        })
        await db.insert(orgMemberQuota).values({ membershipId })
        const request = { orgId, membershipId, window: '5h' } as const
        await db.insert(orgUsageRequest).values({ ...request, id: 'pending' })
        await expect(
          db
            .insert(orgUsageRequest)
            .values({ ...request, id: 'duplicate', window: 'month' })
            .execute(),
        ).rejects.toMatchObject({
          cause: { code: '23505' },
        })
        await expect(
          db
            .insert(orgUsageRequest)
            .values({ ...request, id: 'invalid', resolvedAt: new Date(), resolution: 'raise' })
            .execute(),
        ).rejects.toMatchObject({ cause: { code: '23514' } })
        await db
          .insert(orgUsageRequest)
          .values({ ...request, id: 'closed', resolvedAt: new Date(), resolution: 'reset' })
        await db.delete(orgMembership).where(eq(orgMembership.id, membershipId))
        expect(await db.select().from(orgMemberQuota)).toEqual([])
        expect(await db.select().from(orgUsageRequest)).toEqual([])
      } finally {
        await database.close()
        await rm(previous, { recursive: true })
      }
    },
    60_000,
  )
})
