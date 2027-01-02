/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resultRows } from '@/db/result-rows'
import {
  inferencePrices,
  inferenceUsage,
  memberRoleGrant,
  orgAgent,
  organization,
  orgMembership,
  orgUsageLimit,
  orgUsageQuota,
  orgMemberQuota,
  user,
} from '@/db/schema'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup } from '@/test-utils/org-groups'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { decodeCursor, encodeCursor } from '@/identity/admin/pagination'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createAdminTestApp, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import type { UsageEventPage, UsageMemberPage, UsageReport, UsageTotals } from '@shared/admin-api'
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test'
import { eq, type SQL, sql } from 'drizzle-orm'
import { agentUsageProvider, recordAgentUsage, retainInferenceHold } from './usage-ledger'

const dayMs = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * dayMs)
const noTotals = { turns: 0, inputTokens: 0, outputTokens: 0, costNanoUsd: '0' }

describe('admin usage API', () => {
  let harness: TestAppHandle

  beforeEach(async () => {
    harness = await createAdminTestApp()
  })

  afterEach(async () => {
    setSystemTime()
    await harness.cleanup()
  })

  const get = (path: string, headers = authHeaders(harness.bearerToken)) =>
    harness.app.handle(new Request(`http://localhost/v1/admin/${path}`, { headers }))

  const events = async (query = '') => {
    const res = await get(`usage-events${query}`)
    expect(res.status).toBe(200)
    return (await res.json()) as UsageEventPage
  }

  const totals = async (query = '') => {
    const res = await get(`usage-totals${query}`)
    expect(res.status).toBe(200)
    return (await res.json()) as UsageTotals
  }

  const makeAdmin = async () => {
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
  }

  /** A user with a membership in `orgId` (this org by default), or in none when `orgId` is null. */
  const addUser = async (name: string, orgId: string | null = getCurrentOrganizationId()) => {
    const id = crypto.randomUUID()
    await harness.db.insert(user).values({ id, name, email: `${id}@example.com`, emailVerified: true })
    if (orgId) {
      await harness.db.insert(orgMembership).values({ id: crypto.randomUUID(), orgId, userId: id })
    }
    return { id, name, email: `${id}@example.com` }
  }

  const addUsage = async (
    values: Partial<Omit<typeof inferenceUsage.$inferInsert, 'createdAt'>> & { userId: string; createdAt?: Date | SQL },
  ) => {
    const id = values.id ?? crypto.randomUUID()
    await harness.db.insert(inferenceUsage).values({
      provider: 'openai',
      model: 'example-model',
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      costNanoUsd: 1000n,
      ...values,
      id,
    })
    return id
  }

  const addAgent = async (name: string, { deleted = false } = {}) => {
    const id = crypto.randomUUID()
    await harness.db.insert(orgAgent).values({
      id,
      orgId: getCurrentOrganizationId(),
      name,
      url: 'wss://agent.test',
      deletedAt: deleted ? new Date() : null,
    })
    return id
  }

  /** Every page of the list, following `nextCursor`; `between` runs before each later page. */
  const allPages = async (query: string, between: () => void = () => {}) => {
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      if (cursor) {
        between()
      }
      const page: UsageEventPage = await events(`${query}${cursor ? `&cursor=${cursor}` : ''}`)
      seen.push(...page.events.map((event) => event.id))
      cursor = page.nextCursor
      pages++
    } while (cursor && pages < 10)
    return { seen, pages }
  }

  const at = (timestamp: string) => sql`${timestamp}::timestamptz`

  it('migrates the index the list without a member filter reads', async () => {
    const indexes = resultRows<{ indexdef: string }>(
      await harness.db.execute(
        sql`select indexdef from pg_indexes where indexname = 'inference_usage_created_at_id_idx'`,
      ),
    )

    expect(indexes.map((index) => index.indexdef)).toEqual([
      expect.stringContaining('ON public.inference_usage USING btree (created_at, id)'),
    ])
  })

  it('answers 401 without a session', async () => {
    expect((await get('usage-events', {})).status).toBe(401)
    expect((await get('usage-totals', {})).status).toBe(401)
  })

  it('refuses a member who is not an admin', async () => {
    for (const path of ['usage-events', 'usage-totals']) {
      const res = await get(path)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    }
  })

  describe('as an admin', () => {
    beforeEach(makeAdmin)

    it('lists every member’s turns newest first, with their name and email', async () => {
      const ana = await addUser('Ana')
      const bruno = await addUser('Bruno')
      const oldest = await addUsage({ userId: ana.id, createdAt: daysAgo(3) })
      const newest = await addUsage({ userId: bruno.id, createdAt: daysAgo(1) })
      const middle = await addUsage({ userId: ana.id, createdAt: daysAgo(2) })

      const page = await events()

      expect(page.events.map((event) => event.id)).toEqual([newest, middle, oldest])
      expect(page.events.map((event) => event.member)).toEqual([bruno, ana, ana])
      expect(page.nextCursor).toBeNull()
    })

    it('filters by member, and the totals add up that member’s turns', async () => {
      const ana = await addUser('Ana')
      const bruno = await addUser('Bruno')
      const first = await addUsage({ userId: ana.id, promptTokens: 100, completionTokens: 10, costNanoUsd: 1000n })
      const second = await addUsage({ userId: ana.id, promptTokens: 200, completionTokens: 20, costNanoUsd: 2000n })
      await addUsage({ userId: bruno.id, promptTokens: 999, completionTokens: 99, costNanoUsd: 9999n })

      const page = await events(`?userId=${ana.id}`)

      expect(page.events.map((event) => event.id).sort()).toEqual([first, second].sort())
      expect(await totals(`?userId=${ana.id}`)).toEqual({
        turns: 2,
        inputTokens: 300,
        outputTokens: 30,
        costNanoUsd: '3000',
      })
    })

    it('refuses an empty member filter instead of dropping it', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id })

      expect((await get('usage-events?userId=')).status).toBe(422)
      expect((await get('usage-totals?userId=')).status).toBe(422)
    })

    it('refuses a member filter holding a NUL, which Postgres text cannot store', async () => {
      expect((await get('usage-events?userId=a%00b')).status).toBe(422)
      expect((await get('usage-totals?userId=a%00b')).status).toBe(422)
    })

    it('covers the last 30 days without dates, and earlier turns with an earlier `from`', async () => {
      const ana = await addUser('Ana')
      const old = await addUsage({ userId: ana.id, createdAt: daysAgo(40) })

      expect((await events()).events).toEqual([])
      expect((await totals()).turns).toBe(0)

      const from = encodeURIComponent(daysAgo(45).toISOString())
      expect((await events(`?from=${from}`)).events.map((event) => event.id)).toEqual([old])
      expect((await totals(`?from=${from}`)).turns).toBe(1)
    })

    it('ends the default window at the time of the request', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id, createdAt: daysAgo(-1) })

      expect((await events()).events).toEqual([])
      expect(await totals()).toEqual(noTotals)
    })

    it('keeps the default window of the first page when a later page comes after the clock moved', async () => {
      const firstRequest = new Date(Math.floor(Date.now() / 1000) * 1000)
      setSystemTime(firstRequest)
      const ana = await addUser('Ana')
      const nearCutoff = new Date(firstRequest.getTime() - 30 * dayMs + 1000)
      const ids = []
      for (let index = 0; index < 3; index++) {
        ids.push(await addUsage({ userId: ana.id, createdAt: nearCutoff }))
      }

      const { seen } = await allPages('?limit=2', () => setSystemTime(new Date(firstRequest.getTime() + 2000)))

      expect([...seen].sort()).toEqual([...ids].sort())
    })

    it('compares `from` and `to` to the microsecond, leaving out a turn at exactly `to`', async () => {
      const ana = await addUser('Ana')
      const second = daysAgo(1).toISOString().slice(0, 19)
      const atTo = await addUsage({ userId: ana.id, createdAt: at(`${second}.123004Z`) })
      await addUsage({ userId: ana.id, createdAt: at(`${second}.123000Z`) })

      const reversed = `?from=${second}.123005Z&to=${second}.123004Z`
      expect((await events(reversed)).events).toEqual([])
      expect(await totals(reversed)).toEqual(noTotals)

      const endingAtRow = `?from=${second}.123001Z&to=${second}.123004Z`
      expect((await events(endingAtRow)).events).toEqual([])
      expect(await totals(endingAtRow)).toEqual(noTotals)

      const endingAfterRow = `?from=${second}.123001Z&to=${second}.123005Z`
      expect((await events(endingAfterRow)).events.map((event) => event.id)).toEqual([atTo])
      expect((await totals(endingAfterRow)).turns).toBe(1)
    })

    it('leaves out a hold that has not settled', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id, settled: false, costNanoUsd: 5000n })

      expect((await events()).events).toEqual([])
      expect(await totals()).toEqual(noTotals)
    })

    it('never shows a member of another organization, even when asked by id', async () => {
      const otherOrgId = crypto.randomUUID()
      await harness.db.insert(organization).values({ id: otherOrgId, name: 'Other', slug: `other-${otherOrgId}` })
      const outsider = await addUser('Outsider', otherOrgId)
      const ana = await addUser('Ana')
      await addUsage({ userId: outsider.id, costNanoUsd: 7000n })
      const own = await addUsage({ userId: ana.id, costNanoUsd: 1000n })

      expect((await events()).events.map((event) => event.id)).toEqual([own])
      expect(await totals()).toEqual({ turns: 1, inputTokens: 100, outputTokens: 10, costNanoUsd: '1000' })
      expect((await events(`?userId=${outsider.id}`)).events).toEqual([])
      expect(await totals(`?userId=${outsider.id}`)).toEqual(noTotals)
    })

    it('never shows a user without a membership', async () => {
      const loner = await addUser('Loner', null)
      await addUsage({ userId: loner.id })

      expect((await events()).events).toEqual([])
      expect(await totals(`?userId=${loner.id}`)).toEqual(noTotals)
    })

    it('names an agent by its row, even a removed one, and falls back to the id', async () => {
      const ana = await addUser('Ana')
      const removedAgent = await addAgent('Removed Agent', { deleted: true })
      await addUsage({ userId: ana.id, provider: agentUsageProvider, model: removedAgent, createdAt: daysAgo(1) })
      await addUsage({ userId: ana.id, provider: agentUsageProvider, model: 'gone-agent', createdAt: daysAgo(2) })

      expect((await events()).events.map((event) => event.source)).toEqual([
        { kind: 'agent', name: 'Removed Agent' },
        { kind: 'agent', name: 'gone-agent' },
      ])
    })

    it('marks a managed model’s turn as a model, named by its model id', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id, provider: 'anthropic', model: 'other-model' })

      expect((await events()).events.map((event) => event.source)).toEqual([{ kind: 'model', name: 'other-model' }])
    })

    // A JS `Date` holds milliseconds, and the session's time zone changes how Postgres prints a `timestamptz`.
    for (const timeZone of ['UTC', 'Asia/Kolkata']) {
      it(`pages through turns written in the same millisecond without skipping or repeating (${timeZone})`, async () => {
        await harness.db.execute(sql.raw(`set local time zone '${timeZone}'`))
        const ana = await addUser('Ana')
        const second = daysAgo(1).toISOString().slice(0, 19)
        const ids = []
        for (const micros of ['123455', '123456', '123456', '123456', '123457']) {
          ids.push(await addUsage({ userId: ana.id, createdAt: at(`${second}.${micros}+00`) }))
        }

        const { seen, pages } = await allPages('?limit=2')

        expect(pages).toBe(3)
        expect(seen).toHaveLength(5)
        expect([...seen].sort()).toEqual([...ids].sort())
        expect(seen[0]).toBe(ids[4])
        expect(seen[4]).toBe(ids[0])
      })
    }

    it('refuses a fractional page size', async () => {
      expect((await get('usage-events?limit=2.5')).status).toBe(422)
    })

    it.each([
      ['not one of ours', 'not-a-cursor'],
      ['a day the calendar lacks', encodeCursor(['2026-02-29 10:00:00.000000', 'id', '2026-03-01 10:00:00.000'])],
      ['an hour past 23', encodeCursor(['2026-03-01 25:00:00.000000', 'id', '2026-03-01 10:00:00.000'])],
      ['an invalid clock', encodeCursor(['2026-03-01 10:00:00.000000', 'id', '2026-02-30 10:00:00.000'])],
      ['in year 0000', encodeCursor(['0000-03-01 10:00:00.000000', 'id', '2026-03-01 10:00:00.000'])],
      ['clocked in year 0000', encodeCursor(['2026-03-01 10:00:00.000000', 'id', '0000-03-01 10:00:00.000'])],
      ['an id with a NUL', encodeCursor(['2026-03-01 10:00:00.000000', 'i\0d', '2026-03-01 10:00:00.000'])],
    ])('answers 400 for a cursor that is %s', async (_, cursor) => {
      const res = await get(`usage-events?cursor=${cursor}`)

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'INVALID_CURSOR' })
    })

    it('answers 400 for a real cursor with trailing punctuation', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id, createdAt: daysAgo(1) })
      await addUsage({ userId: ana.id, createdAt: daysAgo(2) })
      const { nextCursor } = await events('?limit=1')

      const res = await get(`usage-events?limit=1&cursor=${nextCursor}!`)

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'INVALID_CURSOR' })
    })

    it.each([
      ['a date alone', '2026-06-01'],
      ['no offset', '2026-06-01T00:00:00'],
      ['a day the calendar lacks', '2026-02-29T00:00:00Z'],
      ['more than six fractional digits', '2026-06-01T00:00:00.1234567Z'],
      ['year 0000', '0000-06-01T00:00:00Z'],
      ['no value', ''],
      ['an offset past 15 hours', '2026-06-01T00:00:00+16:00'],
      ['extra text', `2026-06-01T00:00:00Z${'0'.repeat(64)}`],
    ])('refuses a bound with %s on both reads', async (_, bound) => {
      for (const path of ['usage-events', 'usage-totals']) {
        for (const name of ['from', 'to']) {
          const res = await get(`${path}?${name}=${encodeURIComponent(bound)}`)

          expect(res.status).toBe(422)
          expect(await res.json()).toMatchObject({ code: 'ORG_INVALID_REQUEST' })
        }
      }
    })

    it('reads a bound at the widest offsets', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id, createdAt: daysAgo(2) })
      const query = `?from=${encodeURIComponent('2000-01-01T00:00:00+15:00')}&to=${encodeURIComponent('2999-01-01T00:00:00-15:59')}`

      expect((await events(query)).events).toHaveLength(1)
    })

    it('finds nothing when `from` is after `to`', async () => {
      const ana = await addUser('Ana')
      await addUsage({ userId: ana.id, createdAt: daysAgo(2) })
      const query = `?from=${encodeURIComponent(daysAgo(1).toISOString())}&to=${encodeURIComponent(daysAgo(3).toISOString())}`

      expect((await events(query)).events).toEqual([])
      expect(await totals(query)).toEqual(noTotals)
    })

    it('reports a recorded agent turn at its exact cost', async () => {
      const ana = await addUser('Ana')
      const agentId = await addAgent('Example Agent')
      await harness.db.insert(inferencePrices).values({
        provider: agentUsageProvider,
        model: agentId,
        inputNanoUsdPerToken: 2500n,
        outputNanoUsdPerToken: 3000n,
      })
      await recordAgentUsage(harness.db, ana.id, agentId, { inputTokens: 3725, outputTokens: 29, totalTokens: 3754 })

      expect(await totals()).toEqual({ turns: 1, inputTokens: 3725, outputTokens: 29, costNanoUsd: '9399500' })
      expect((await events()).events).toMatchObject([
        {
          member: ana,
          source: { kind: 'agent', name: 'Example Agent' },
          inputTokens: 3725,
          outputTokens: 29,
          totalTokens: 3754,
          costNanoUsd: '9399500',
        },
      ])
    })

    describe('report', () => {
      const report = async (query = '') => {
        const res = await get(`usage-report${query}`)
        expect(res.status).toBe(200)
        return (await res.json()) as UsageReport
      }

      it('sums the window per UTC day and per source, beside the cost of the window before it', async () => {
        const ana = await addUser('Ana')
        const bruno = await addUser('Bruno')
        const agentId = await addAgent('Researcher')
        const agent = { provider: agentUsageProvider, model: agentId }
        await addUsage({ userId: ana.id, ...agent, costNanoUsd: 1000n, createdAt: new Date('2026-03-01T08:00:00Z') })
        await addUsage({ userId: bruno.id, costNanoUsd: 3000n, createdAt: new Date('2026-03-03T23:59:00Z') })
        await addUsage({ userId: ana.id, ...agent, costNanoUsd: 500n, createdAt: new Date('2026-03-03T01:00:00Z') })
        await addUsage({ userId: ana.id, costNanoUsd: 700n, createdAt: new Date('2026-02-26T12:00:00Z') })
        await addUsage({ userId: ana.id, costNanoUsd: 9000n, createdAt: new Date('2026-02-25T12:00:00Z') })
        // At exactly `to`: outside the half-open window, so in neither the totals nor any day.
        await addUsage({ userId: ana.id, costNanoUsd: 20_000n, createdAt: new Date('2026-03-04T00:00:00Z') })
        await addUsage({
          userId: ana.id,
          costNanoUsd: 50n,
          settled: false,
          createdAt: new Date('2026-03-02T00:00:00Z'),
        })

        await harness.db.update(orgUsageQuota).set({ monthFrom: new Date('2026-03-04T00:00:00Z') })
        const result = await report('?from=2026-03-01T00:00:00Z&to=2026-03-04T00:00:00Z')

        expect(result.totals).toEqual({ turns: 3, inputTokens: 300, outputTokens: 30, costNanoUsd: '4500' })
        expect(result.previousCostNanoUsd).toBe('700')
        const modelKey = 'model:openai:example-model'
        const agentKey = `agent:${agentId}`
        expect(result.days).toEqual([
          { day: '2026-03-01', costNanoUsd: '1000', bySource: [{ key: agentKey, costNanoUsd: '1000' }] },
          { day: '2026-03-02', costNanoUsd: '0', bySource: [] },
          {
            day: '2026-03-03',
            costNanoUsd: '3500',
            bySource: [
              { key: modelKey, costNanoUsd: '3000' },
              { key: agentKey, costNanoUsd: '500' },
            ],
          },
        ])
        expect(result.sources).toEqual([
          {
            key: modelKey,
            kind: 'model',
            name: 'example-model',
            turns: 1,
            inputTokens: 100,
            outputTokens: 10,
            costNanoUsd: '3000',
          },
          {
            key: agentKey,
            kind: 'agent',
            name: 'Researcher',
            turns: 2,
            inputTokens: 200,
            outputTokens: 20,
            costNanoUsd: '1500',
          },
        ])
        expect((await report(`?from=2026-03-01T00:00:00Z&to=2026-03-04T00:00:00Z&userId=${bruno.id}`)).totals).toEqual({
          turns: 1,
          inputTokens: 100,
          outputTokens: 10,
          costNanoUsd: '3000',
        })
      })

      it('lists the 31 UTC days the default 30-day window touches, ending today', async () => {
        setSystemTime(new Date('2026-03-15T12:00:00Z'))
        const result = await report()
        expect(result.days).toHaveLength(31)
        expect(result.days[0].day).toBe('2026-02-13')
        expect(result.days.at(-1)?.day).toBe('2026-03-15')
      })

      it('refuses a bound that is not a timestamp, and a window of decades', async () => {
        expect((await get('usage-report?from=yesterday')).status).toBe(422)
        expect((await get('usage-report?from=1990-01-01T00:00:00Z&to=2026-01-01T00:00:00Z')).status).toBe(422)
      })
    })

    describe('members', () => {
      const members = async (query = '') => {
        const res = await get(`usage-members${query}`)
        expect(res.status).toBe(200)
        return (await res.json()) as UsageMemberPage
      }

      /** Every page of the members list, following `nextCursor`; `between` runs before each later page. */
      const allMemberPages = async (query: string, between: () => void | Promise<void> = () => {}) => {
        const pages: string[][] = []
        let cursor: string | null = null
        do {
          if (cursor) {
            await between()
          }
          const page: UsageMemberPage = await members(`${query}${cursor ? `&cursor=${cursor}` : ''}`)
          pages.push(page.members.map((row) => row.member.id))
          cursor = page.nextCursor
        } while (cursor && pages.length < 10)
        return pages
      }

      /** A member with access, so their groups count. */
      const addMember = async (name: string) => {
        const id = crypto.randomUUID()
        await harness.db.insert(user).values({ id, name, email: `${id}@example.com`, emailVerified: true })
        const membership = await addTestMembership(harness.db, id)
        return { member: { id, name, email: `${id}@example.com` }, membershipId: membership.id }
      }

      /** The rolling windows of a member who spent `spentNanoUsd` in both, against the registered limits. */
      const rollingOf = (spentNanoUsd: string) => {
        return {
          fiveHour: { spentNanoUsd, limitCents: 1_500 },
          sevenDay: { spentNanoUsd, limitCents: 7_500 },
        }
      }

      it('refuses to show meters before the quota row is initialized', async () => {
        const { member } = await addMember('Ana')
        await harness.db.delete(orgUsageQuota).where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
        const response = await get(`usage-members?userId=${member.id}`)
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ code: 'USAGE_QUOTA_UNAVAILABLE' })
      })

      it('keeps historical costs while resets and disabled limits change only the meters', async () => {
        const { member, membershipId } = await addMember('Ana')
        await addUsage({ userId: member.id, costNanoUsd: 10_000_000n })
        const query = '?userId=' + member.id
        const before = await totals(query)
        const [original] = (await members(query)).members
        expect(original).toMatchObject({ fiveHour: null, sevenDay: null, monthToDateNanoUsd: '10000000' })
        expect(original).not.toHaveProperty('monthQuotaNanoUsd')
        await setUsageQuotas(harness.db, { registeredFiveHourCents: 1, registeredSevenDayCents: 2 })
        await harness.db.insert(orgMemberQuota).values({ membershipId, sevenDayFrom: sql`now()` })
        await harness.db.update(orgUsageQuota).set({ monthFrom: sql`now()` })
        expect((await members(query)).members).toMatchObject([
          {
            costNanoUsd: '10000000',
            monthToDateNanoUsd: '10000000',
            monthQuotaNanoUsd: '0',
            fiveHour: { spentNanoUsd: '10000000', limitCents: 1 },
            sevenDay: { spentNanoUsd: '0', limitCents: 2 },
          },
        ])
        await setUsageQuotas(harness.db, { registeredFiveHourCents: null })
        expect((await members(query)).members[0]).toMatchObject({
          fiveHour: null,
          sevenDay: { spentNanoUsd: '0', limitCents: 2 },
        })
        expect(await totals(query)).toEqual(before)
      })

      it('lists members with usage in the window, highest cost first, with month to date and limits', async () => {
        await setUsageQuotas(harness.db, { registeredFiveHourCents: 1_500, registeredSevenDayCents: 7_500 })
        const ana = await addMember('Ana')
        const bruno = await addMember('Bruno')
        await addMember('Carla')
        await addUsage({ userId: bruno.member.id, costNanoUsd: 1000n })
        // A request still running: its hold counts in the month and the rolling windows, as enforcement
        // counts it, but not in the window's cost.
        await addUsage({ userId: bruno.member.id, costNanoUsd: 500n, settled: false })
        await addUsage({ userId: ana.member.id, costNanoUsd: 3000n })
        await addUsage({ userId: ana.member.id, costNanoUsd: 5000n, createdAt: daysAgo(40) })
        await seedLocalGroup(harness.db, 'engineering', [bruno.membershipId])
        await harness.db.insert(orgUsageLimit).values([
          {
            id: crypto.randomUUID(),
            orgId: getCurrentOrganizationId(),
            membershipId: ana.membershipId,
            monthlyLimitCents: 150,
          },
          {
            id: crypto.randomUUID(),
            orgId: getCurrentOrganizationId(),
            localGroupId: 'engineering',
            monthlyLimitCents: 200,
          },
        ])

        expect((await members()).members).toEqual([
          {
            member: ana.member,
            turns: 1,
            inputTokens: 100,
            outputTokens: 10,
            costNanoUsd: '3000',
            monthToDateNanoUsd: '3000',
            limit: { memberCents: 150, group: null },
            ...rollingOf('3000'),
          },
          {
            member: bruno.member,
            turns: 1,
            inputTokens: 100,
            outputTokens: 10,
            costNanoUsd: '1000',
            monthToDateNanoUsd: '1500',
            limit: { memberCents: null, group: { groupId: 'engineering', name: 'engineering', cents: 200 } },
            ...rollingOf('1500'),
          },
        ])
      })

      it('pages by cost, highest first, then by id, without skipping or repeating a tie', async () => {
        const added = await Promise.all(['Ana', 'Bruno', 'Carla', 'Davi', 'Eva'].map(addMember))
        const costs = [3000n, 2000n, 2000n, 2000n, 1000n]
        for (const [index, { member }] of added.entries()) {
          await addUsage({ userId: member.id, costNanoUsd: costs[index] })
        }
        const ties = added
          .slice(1, 4)
          .map(({ member }) => member.id)
          .sort()
        const expected = [added[0].member.id, ...ties, added[4].member.id]

        const pages = await allMemberPages('?limit=2')

        expect(pages.map((page) => page.length)).toEqual([2, 2, 1])
        expect(pages.flat()).toEqual(expected)
        expect((await members('?limit=5')).nextCursor).toBeNull()
      })

      it('keeps the default window of the first page when a later page comes after the clock moved', async () => {
        const firstRequest = new Date(Math.floor(Date.now() / 1000) * 1000)
        setSystemTime(firstRequest)
        const nearCutoff = new Date(firstRequest.getTime() - 30 * dayMs + 1000)
        const added = await Promise.all(['Ana', 'Bruno', 'Carla'].map(addMember))
        for (const { member } of added) {
          await addUsage({ userId: member.id, createdAt: nearCutoff })
        }

        const pages = await allMemberPages('?limit=2', () => {
          setSystemTime(new Date(firstRequest.getTime() + 2000))
        })

        expect(pages.flat().sort()).toEqual(added.map(({ member }) => member.id).sort())
      })

      /** Three members at 3000, 2000 and 1000, paged one at a time, highest cost first. */
      const addRankedMembers = async () => {
        const added = await Promise.all(['Ana', 'Bruno', 'Carla'].map(addMember))
        for (const [index, { member }] of added.entries()) {
          await addUsage({ userId: member.id, costNanoUsd: BigInt(3000 - index * 1000) })
        }
        return added.map(({ member }) => member.id)
      }

      it('refuses the next page when a hold settles and lifts an unseen member past the cursor', async () => {
        const [ana, , carla] = await addRankedMembers()
        const hold = await addUsage({ userId: carla, costNanoUsd: 5000n, settled: false })
        const first = await members('?limit=1')
        expect(first.members.map((row) => row.member.id)).toEqual([ana])

        await retainInferenceHold(harness.db, hold)
        const res = await get(`usage-members?limit=1&cursor=${first.nextCursor}`)

        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({ code: 'INVALID_CURSOR' })
      })

      it('lists every member once when a hold settles without crossing the cursor', async () => {
        const ranked = await addRankedMembers()
        const hold = await addUsage({ userId: ranked[2], costNanoUsd: 500n, settled: false })

        const pages = await allMemberPages('?limit=1', () => retainInferenceHold(harness.db, hold))

        expect(pages.flat()).toEqual(ranked)
      })

      it('lists every member once when a member already shown costs more by the next page', async () => {
        const ranked = await addRankedMembers()
        const hold = await addUsage({ userId: ranked[0], costNanoUsd: 5000n, settled: false })

        const pages = await allMemberPages('?limit=1', () => retainInferenceHold(harness.db, hold))

        expect(pages.flat()).toEqual(ranked)
      })

      it('refuses a cursor that is not a members cursor', async () => {
        await addRankedMembers()
        const { nextCursor } = await members('?limit=1')
        const [cost = '', id = '', now = ''] = decodeCursor(`${nextCursor}`, 4) ?? []
        for (const cursor of [
          'nope',
          encodeCursor(['2026-03-01 00:00:00', id, now, '1']),
          encodeCursor([cost, id]),
          encodeCursor([cost, id, now]),
          ...['', '-1', '1.5', 'one', '2'].map((delivered) => encodeCursor([cost, id, now, delivered])),
        ]) {
          const res = await get(`usage-members?limit=1&cursor=${cursor}`)
          expect(res.status).toBe(400)
          expect(await res.json()).toMatchObject({ code: 'INVALID_CURSOR' })
        }
        expect((await get(`usage-members?limit=1&cursor=${encodeCursor([cost, id, now, '1'])}`)).status).toBe(200)
      })

      it('returns one member even without usage, and a 404 for someone who is not a member', async () => {
        const carla = await addMember('Carla')
        await addUsage({ userId: (await addMember('Bruno')).member.id })
        expect(await members(`?userId=${carla.member.id}&limit=1`)).toEqual({
          nextCursor: null,
          members: [
            {
              member: carla.member,
              turns: 0,
              inputTokens: 0,
              outputTokens: 0,
              costNanoUsd: '0',
              monthToDateNanoUsd: '0',
              limit: { memberCents: null, group: null },
              // Nothing spent in the rolling windows, so there is nothing to show against them.
              fiveHour: null,
              sevenDay: null,
            },
          ],
        })
        const outsider = await addUser('Outsider', null)
        const res = await get(`usage-members?userId=${outsider.id}`)
        expect(res.status).toBe(404)
        expect(await res.json()).toMatchObject({ code: 'MEMBER_NOT_FOUND' })
      })
    })
  })
})
