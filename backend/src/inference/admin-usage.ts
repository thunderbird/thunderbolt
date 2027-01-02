/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { inferenceUsage, orgAgent, orgMembership, user } from '@/db/schema'
import type { AuthAdapter } from '@/identity/access'
import { createAdminRoutes } from '@/identity/admin-macro'
import {
  beforeUtcTimestampCursor,
  decodeCursor,
  exactUtcTimestamp,
  isExactTimestamp,
  pageQuery,
  toPage,
} from '@/identity/admin/pagination'
import { findMembershipId } from '@/identity/admin/groups'
import { invalidCursor } from '@/identity/admin/route-helpers'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { loadMemberGroups } from '@/org/access'
import { orgInvalidRequest } from '@/org/resource-secrets'
import {
  adminPageSize,
  type MemberUsageLimit,
  type RollingUsage,
  type UsageSourceSummary,
  type UsageTotals,
} from '@shared/admin-api'
import { isTimestampBound, usageUserIdMaxLength } from '@shared/timestamp-bounds'
import { and, desc, eq, not, type SQLWrapper, sql } from 'drizzle-orm'
import { t } from 'elysia'
import { agentUsageProvider, loadMemberUsageLimit, readInferenceSpend } from './usage-ledger'

// The bounds stay text, which `timestampBound` checks: a `Date` would drop their microseconds. A NUL in `userId`
// is refused here, since Postgres text cannot hold one.
const usageQuery = {
  userId: t.Optional(t.String({ minLength: 1, maxLength: usageUserIdMaxLength, pattern: '^[^\\u0000]*$' })),
  from: t.Optional(t.String()),
  to: t.Optional(t.String()),
}

/** A `from` or `to` bound, as sent, once it names a real instant with an offset. Anything else is a 422. */
const timestampBound = (bound: string) => {
  if (!isTimestampBound(bound)) {
    throw orgInvalidRequest()
  }
  return bound
}

type UsageFilter = { userId?: string; from?: string; to?: string }

/** The clock as `exactUtcTimestamp` text, which the usage cursor carries so every page shares one window. */
const utcNow = () => new Date().toISOString().replace('T', ' ').slice(0, 23)

export type UsageEventView = {
  id: string
  createdAt: Date
  member: { id: string; name: string; email: string }
  source: { kind: 'agent' | 'model'; name: string }
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costNanoUsd: string
}

/** Join condition: the usage row's user is a member of the current organization. */
const isOrgMember = () =>
  and(eq(orgMembership.userId, inferenceUsage.userId), eq(orgMembership.orgId, getCurrentOrganizationId()))

/** Joins the org agent an agent row was metered for. No `deleted_at` filter: a removed agent keeps its name. */
const usageAgentJoin = () =>
  and(
    eq(inferenceUsage.provider, agentUsageProvider),
    eq(orgAgent.id, inferenceUsage.model),
    eq(orgAgent.orgId, getCurrentOrganizationId()),
  )

/** A ledger row's source as the usage screens show it: an agent by name, else a model by its id. */
const usageSourceOf = (provider: string, model: string, agentName: string | null) =>
  provider === agentUsageProvider
    ? { key: `agent:${model}`, kind: 'agent' as const, name: agentName ?? model }
    : { key: `model:${provider}:${model}`, kind: 'model' as const, name: model }

const usageWindowMs = 720 * 60 * 60 * 1000

/** The window's bounds: up to `to`, else `now`; from `from`, else the 30 days before that. */
const usageBounds = ({ from, to }: UsageFilter, now: string) => {
  const upper = to === undefined ? sql`${now}::timestamp at time zone 'UTC'` : sql`${timestampBound(to)}::timestamptz`
  // Hours, not days: Postgres adds days in the session's time zone, which moves the bound across a DST change.
  const lower = from === undefined ? sql`${upper} - interval '720 hours'` : sql`${timestampBound(from)}::timestamptz`
  return { lower, upper }
}

/**
 * Settled turns in [`from`, `to`), half-open like the report's days. Without `to`, up to `now`; without `from`, the
 * 30 days before that.
 */
const usageFilters = (filter: UsageFilter, now: string) => {
  const { lower, upper } = usageBounds(filter, now)
  return [
    eq(inferenceUsage.settled, true),
    filter.userId === undefined ? undefined : eq(inferenceUsage.userId, filter.userId),
    sql`${inferenceUsage.createdAt} >= ${lower}`,
    sql`${inferenceUsage.createdAt} < ${upper}`,
  ]
}

const dayMs = 24 * 60 * 60 * 1000

/** The most days a report lists, about ten years: past it the window is refused rather than built. */
const maxReportDays = 3700

/** Every UTC day the window `[from, to)` touches, oldest first, as `YYYY-MM-DD`, with the window's defaults. */
const reportDays = ({ from, to }: UsageFilter, now: string) => {
  const upper = to === undefined ? new Date(`${now.replace(' ', 'T')}Z`).getTime() : Date.parse(to)
  const lower = from === undefined ? upper - usageWindowMs : Date.parse(from)
  const first = Math.floor(lower / dayMs) * dayMs
  if ((upper - first) / dayMs > maxReportDays) {
    throw orgInvalidRequest()
  }
  const days: string[] = []
  for (let day = first; day < upper; day += dayMs) {
    days.push(new Date(day).toISOString().slice(0, 10))
  }
  return days
}

/** Total cost of the grouped rows as exact `numeric` text, 0 when there are none. */
const sumCost = () => sql<string>`coalesce(sum(${inferenceUsage.costNanoUsd}), 0)::text`

/** Turns, tokens and cost of the rows a query groups. Postgres sums the cost as `numeric`, so the text is exact. */
const usageSums = () => ({
  turns: sql<number>`count(*)`.mapWith(Number),
  inputTokens: sql<number>`coalesce(sum(${inferenceUsage.promptTokens}), 0)`.mapWith(Number),
  outputTokens: sql<number>`coalesce(sum(${inferenceUsage.completionTokens}), 0)`.mapWith(Number),
  costNanoUsd: sumCost(),
})

/** Where a page starts: after the previous page's last row, in the window of the first page's clock. */
type UsagePosition = { after?: [string, string]; now: string }

/** An events cursor packs `[at, id, now]`: the last event's time and id, and the first page's clock. One not ours is a 400. */
const decodeUsageCursor = (cursor: string | undefined): UsagePosition => {
  if (cursor === undefined) {
    return { now: utcNow() }
  }
  const [at, id, now] = decodeCursor(cursor, 3) ?? []
  if (!at || !id || !now || !isExactTimestamp(at) || !isExactTimestamp(now)) {
    throw invalidCursor()
  }
  return { after: [at, id], now }
}

/** One page of the org members' metered turns, agents' and managed models' together, newest first. */
export const listUsageEvents = async (
  database: QueryableDatabase,
  { after, now, limit, ...filter }: UsageFilter & UsagePosition & { limit: number },
): Promise<{ events: UsageEventView[]; nextCursor: string | null }> => {
  const rows = await database
    .select({
      id: inferenceUsage.id,
      createdAt: inferenceUsage.createdAt,
      cursorAt: exactUtcTimestamp(inferenceUsage.createdAt),
      member: { id: user.id, name: user.name, email: user.email },
      provider: inferenceUsage.provider,
      model: inferenceUsage.model,
      agentName: orgAgent.name,
      inputTokens: inferenceUsage.promptTokens,
      outputTokens: inferenceUsage.completionTokens,
      totalTokens: inferenceUsage.totalTokens,
      costNanoUsd: inferenceUsage.costNanoUsd,
    })
    .from(inferenceUsage)
    .innerJoin(orgMembership, isOrgMember())
    .innerJoin(user, eq(user.id, inferenceUsage.userId))
    .leftJoin(orgAgent, usageAgentJoin())
    .where(
      and(
        ...usageFilters(filter, now),
        after ? beforeUtcTimestampCursor(inferenceUsage.createdAt, inferenceUsage.id, after) : undefined,
      ),
    )
    .orderBy(desc(inferenceUsage.createdAt), desc(inferenceUsage.id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.cursorAt, row.id, now])
  return {
    events: page.items.map(({ cursorAt: _, provider, model, agentName, costNanoUsd, ...row }) => ({
      ...row,
      source: (({ kind, name }) => ({ kind, name }))(usageSourceOf(provider, model, agentName)),
      costNanoUsd: costNanoUsd.toString(),
    })),
    nextCursor: page.nextCursor,
  }
}

/** Turns, tokens and cost of the whole filter. */
export const getUsageTotals = async (database: QueryableDatabase, filter: UsageFilter) => {
  const [totals] = await database
    .select(usageSums())
    .from(inferenceUsage)
    .innerJoin(orgMembership, isOrgMember())
    .where(and(...usageFilters(filter, utcNow())))
  return totals
}

export type UsageReportView = {
  totals: UsageTotals
  previousCostNanoUsd: string
  days: { day: string; costNanoUsd: string; bySource: { key: string; costNanoUsd: string }[] }[]
  sources: UsageSourceSummary[]
}

/** Sort comparator, highest cost first. Compares as `BigInt` so large nano-USD totals keep their order. */
const byCostDesc = (a: { costNanoUsd: string }, b: { costNanoUsd: string }) => {
  const diff = BigInt(b.costNanoUsd) - BigInt(a.costNanoUsd)
  return diff > 0n ? 1 : diff < 0n ? -1 : 0
}

/**
 * The filter's totals, the cost of the same-length window just before it, its cost per UTC day and per source, and
 * each source's sums. One grouped read gives everything but the previous window; the cost is summed as `bigint`.
 */
export const getUsageReport = async (database: QueryableDatabase, filter: UsageFilter): Promise<UsageReportView> => {
  const now = utcNow()
  const days = reportDays(filter, now)
  const { lower, upper } = usageBounds(filter, now)
  const day = sql<string>`to_char(${inferenceUsage.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`
  const [rows, [previous]] = await Promise.all([
    database
      .select({
        day,
        provider: inferenceUsage.provider,
        model: inferenceUsage.model,
        agentName: orgAgent.name,
        ...usageSums(),
      })
      .from(inferenceUsage)
      .innerJoin(orgMembership, isOrgMember())
      .leftJoin(orgAgent, usageAgentJoin())
      .where(and(...usageFilters(filter, now)))
      .groupBy(day, inferenceUsage.provider, inferenceUsage.model, orgAgent.name),
    database
      .select({ costNanoUsd: sumCost() })
      .from(inferenceUsage)
      .innerJoin(orgMembership, isOrgMember())
      .where(
        and(
          eq(inferenceUsage.settled, true),
          filter.userId === undefined ? undefined : eq(inferenceUsage.userId, filter.userId),
          sql`${inferenceUsage.createdAt} >= ${lower} - (${upper} - ${lower})`,
          sql`${inferenceUsage.createdAt} < ${lower}`,
        ),
      ),
  ])

  const sources = new Map<string, UsageSourceSummary & { cost: bigint }>()
  const dayCosts = new Map(days.map((key) => [key, new Map<string, bigint>()]))
  for (const row of rows) {
    const source = usageSourceOf(row.provider, row.model, row.agentName)
    const cost = BigInt(row.costNanoUsd)
    const summary = sources.get(source.key) ?? {
      ...source,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      costNanoUsd: '0',
      cost: 0n,
    }
    summary.turns += row.turns
    summary.inputTokens += row.inputTokens
    summary.outputTokens += row.outputTokens
    summary.cost += cost
    sources.set(source.key, summary)
    // A row at exactly `to` falls on a day the window does not list; the totals still count it.
    const bySource = dayCosts.get(row.day)
    bySource?.set(source.key, (bySource.get(source.key) ?? 0n) + cost)
  }
  const summaries = [...sources.values()].map(({ cost, ...summary }) => ({ ...summary, costNanoUsd: cost.toString() }))
  const sum = (pick: (summary: UsageSourceSummary) => number) => summaries.reduce((total, s) => total + pick(s), 0)
  return {
    totals: {
      turns: sum((s) => s.turns),
      inputTokens: sum((s) => s.inputTokens),
      outputTokens: sum((s) => s.outputTokens),
      costNanoUsd: summaries.reduce((total, s) => total + BigInt(s.costNanoUsd), 0n).toString(),
    },
    previousCostNanoUsd: previous.costNanoUsd,
    days: [...dayCosts].map(([key, bySource]) => ({
      day: key,
      costNanoUsd: [...bySource.values()].reduce((total, cost) => total + cost, 0n).toString(),
      bySource: [...bySource]
        .map(([sourceKey, cost]) => ({ key: sourceKey, costNanoUsd: cost.toString() }))
        .sort(byCostDesc),
    })),
    sources: summaries.sort(byCostDesc),
  }
}

export type UsageMemberRowView = {
  member: { id: string; name: string; email: string }
  turns: number
  inputTokens: number
  outputTokens: number
  costNanoUsd: string
  monthToDateNanoUsd: string
  monthQuotaNanoUsd?: string
  limit: MemberUsageLimit
  fiveHour: RollingUsage | null
  sevenDay: RollingUsage | null
}

/** A member's cost in the window: the members list's sort key, which its cursor carries. */
const memberCost = sql`sum(${inferenceUsage.costNanoUsd})`

/** A members cursor's cost or delivered count: a whole number, as `numeric` text for the cost. */
const isWholeNumber = (value: string) => /^\d+$/.test(value)

/** Where a members page starts, and how many members the earlier pages delivered. */
type MembersPosition = UsagePosition & { delivered: number }

/** A members cursor packs `[cost, id, now, delivered]`. One not ours is a 400. */
const decodeMembersCursor = (cursor: string | undefined): MembersPosition => {
  if (cursor === undefined) {
    return { now: utcNow(), delivered: 0 }
  }
  const [cost = '', id, now = '', delivered = ''] = decodeCursor(cursor, 4) ?? []
  if (!id || !isWholeNumber(cost) || !isExactTimestamp(now) || !isWholeNumber(delivered)) {
    throw invalidCursor()
  }
  return { after: [cost, id], now, delivered: Number(delivered) }
}

/** A member ranked at or before the cursor's `[cost, id]`, which puts them on an earlier page. */
const rankedAtOrBefore = (cost: SQLWrapper, id: SQLWrapper, [atCost, atId]: [string, string]) =>
  sql`(${cost} > ${atCost}::numeric or (${cost} = ${atCost}::numeric and ${id} <= ${atId}))`

/**
 * One page of each member's usage in the window, their limits, and their spend this UTC month and in the rolling
 * windows, holds included as enforcement counts them. Without `userId`, the members with usage in the window, highest
 * cost first; with it, that member alone, or a 404 when not a member. The limit and spend reads run for the page's
 * members only.
 *
 * A hold settles after its `created_at`, so between pages an unseen member's cost can rise past the cursor and land on
 * no page. A later page therefore counts the members ranked at or before the cursor, in the same statement, and is a
 * 400 `INVALID_CURSOR` when that differs from what the earlier pages delivered. Costs never fall, so a seen member
 * stays counted.
 */
export const listUsageMembers = async (
  database: QueryableDatabase,
  adapter: AuthAdapter,
  { after, now, delivered, limit, ...filter }: UsageFilter & MembersPosition & { limit: number },
): Promise<{ members: UsageMemberRowView[]; nextCursor: string | null }> => {
  const sums = usageSums()
  // Postgres refuses an aggregate in a window's FILTER, hence the sum of a cast.
  const earlier = after ? rankedAtOrBefore(memberCost, user.id, after) : sql`false`
  const grouped = database
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      membershipId: sql<string>`${orgMembership.id}`.as('membership_id'),
      turns: sums.turns.as('turns'),
      inputTokens: sums.inputTokens.as('input_tokens'),
      outputTokens: sums.outputTokens.as('output_tokens'),
      costNanoUsd: sums.costNanoUsd.as('cost_nano_usd'),
      cost: memberCost.as('cost'),
      ranked: sql<number>`sum((${earlier})::int) over ()`.mapWith(Number).as('ranked'),
    })
    .from(inferenceUsage)
    .innerJoin(orgMembership, isOrgMember())
    .innerJoin(user, eq(user.id, inferenceUsage.userId))
    .where(and(...usageFilters(filter, now)))
    .groupBy(user.id, user.name, user.email, orgMembership.id)
    .as('grouped')
  const usage = await database
    .select({
      member: { id: grouped.id, name: grouped.name, email: grouped.email },
      membershipId: grouped.membershipId,
      turns: grouped.turns,
      inputTokens: grouped.inputTokens,
      outputTokens: grouped.outputTokens,
      costNanoUsd: grouped.costNanoUsd,
      ranked: grouped.ranked,
    })
    .from(grouped)
    .where(after ? not(rankedAtOrBefore(grouped.cost, grouped.id, after)) : undefined)
    .orderBy(desc(grouped.cost), grouped.id)
    .limit(limit + 1)
  // A cursor is only handed out with a member after it, and costs never fall, so an empty later page means the list
  // changed too.
  if (after && usage[0]?.ranked !== delivered) {
    throw invalidCursor()
  }
  const page = toPage(usage, limit, (row) => [row.costNanoUsd, row.member.id, now, String(delivered + limit)])
  const rows =
    filter.userId === undefined || after || usage.length > 0
      ? page.items.map(({ ranked: _, ...row }) => row)
      : [await memberWithoutUsage(database, filter.userId)]
  if (rows.length === 0) {
    return { members: [], nextCursor: null }
  }

  const members = await Promise.all(
    rows.map(async ({ membershipId, ...row }) => {
      const [memberGroups, spend] = await Promise.all([
        loadMemberGroups({ adapter, database }, row.member.id),
        readInferenceSpend(database, row.member.id, false),
      ])
      // A member without access has no groups that count; their own limit still shows.
      const groups = memberGroups ?? { userId: row.member.id, membershipId, localGroupIds: [], scimGroups: [] }
      const { hasRollingSpend, limits } = spend
      return {
        ...row,
        monthToDateNanoUsd: spend.monthToDateNanoUsd.toString(),
        ...(spend.monthSpentNanoUsd !== spend.monthToDateNanoUsd && {
          monthQuotaNanoUsd: spend.monthSpentNanoUsd.toString(),
        }),
        limit: await loadMemberUsageLimit(database, groups),
        fiveHour:
          hasRollingSpend && limits.fiveHourCents !== null
            ? { spentNanoUsd: spend.fiveHourSpentNanoUsd.toString(), limitCents: limits.fiveHourCents }
            : null,
        sevenDay:
          hasRollingSpend && limits.sevenDayCents !== null
            ? { spentNanoUsd: spend.sevenDaySpentNanoUsd.toString(), limitCents: limits.sevenDayCents }
            : null,
      }
    }),
  )
  return { members, nextCursor: page.nextCursor }
}

/** A member of the org with zero usage, as a members row; a 404 `MEMBER_NOT_FOUND` when not a member. */
const memberWithoutUsage = async (database: QueryableDatabase, userId: string) => {
  const membershipId = await findMembershipId(database, userId)
  const [member] = await database
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, userId))
  return { member, membershipId, turns: 0, inputTokens: 0, outputTokens: 0, costNanoUsd: '0' }
}

/** The org's metered turns for admins: a page of events, the totals, the report and the members of the same filter. */
export const createUsageAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('usage-admin-routes', auth, database)
    .get(
      '/admin/usage-events',
      ({ query: { cursor, limit, ...filter } }) =>
        listUsageEvents(database, { ...filter, ...decodeUsageCursor(cursor), limit: limit ?? adminPageSize }),
      { query: t.Object({ ...pageQuery, ...usageQuery }) },
    )
    .get('/admin/usage-totals', ({ query }) => getUsageTotals(database, query), { query: t.Object(usageQuery) })
    .get('/admin/usage-report', ({ query }) => getUsageReport(database, query), { query: t.Object(usageQuery) })
    .get(
      '/admin/usage-members',
      async ({ query: { cursor, limit, ...filter } }) =>
        listUsageMembers(database, (await auth.$context).adapter, {
          ...filter,
          ...decodeMembersCursor(cursor),
          limit: limit ?? adminPageSize,
        }),
      { query: t.Object({ ...pageQuery, ...usageQuery }) },
    )
