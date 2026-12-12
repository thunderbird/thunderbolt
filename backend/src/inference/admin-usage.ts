/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { inferenceUsage, orgAgent, orgMembership, user } from '@/db/schema'
import { createAdminRoutes } from '@/identity/admin-macro'
import {
  beforeUtcTimestampCursor,
  decodeCursor,
  exactUtcTimestamp,
  isExactTimestamp,
  isRealDateTime,
  pageQuery,
  toPage,
} from '@/identity/admin/pagination'
import { invalidCursor } from '@/identity/admin/route-helpers'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { orgInvalidRequest } from '@/org/resource-secrets'
import { adminPageSize } from '@shared/admin-api'
import { and, desc, eq, sql } from 'drizzle-orm'
import { t } from 'elysia'
import { agentUsageProvider } from './usage-ledger'

// The bounds stay text, which `timestampBound` checks: a `Date` would drop their microseconds.
const usageQuery = {
  userId: t.Optional(t.String({ minLength: 1, maxLength: 255 })),
  from: t.Optional(t.String()),
  to: t.Optional(t.String()),
}

// Postgres reads a timestamp without an offset in the session's time zone, and rounds past six fractional digits.
const timestampBoundPattern =
  /^(?<date>\d{4}-\d{2}-\d{2})T(?<time>\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-](0\d|1[0-5]):[0-5]\d)$/

/** A `from` or `to` bound, as sent, once it names a real instant with an offset. Anything else is a 422. */
const timestampBound = (bound: string) => {
  const groups = timestampBoundPattern.exec(bound)?.groups
  if (!groups || !isRealDateTime(groups.date, groups.time)) {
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

const isOrgMember = () =>
  and(eq(orgMembership.userId, inferenceUsage.userId), eq(orgMembership.orgId, getCurrentOrganizationId()))

/** Settled turns from `from` to `to`. Without `to`, up to `now`; without `from`, the 30 days before that. */
const usageFilters = ({ userId, from, to }: UsageFilter, now: string) => {
  const upper = to === undefined ? sql`${now}::timestamp at time zone 'UTC'` : sql`${timestampBound(to)}::timestamptz`
  // Hours, not days: Postgres adds days in the session's time zone, which moves the bound across a DST change.
  const lower = from === undefined ? sql`${upper} - interval '720 hours'` : sql`${timestampBound(from)}::timestamptz`
  return [
    eq(inferenceUsage.settled, true),
    userId === undefined ? undefined : eq(inferenceUsage.userId, userId),
    sql`${inferenceUsage.createdAt} >= ${lower}`,
    sql`${inferenceUsage.createdAt} <= ${upper}`,
  ]
}

/** Where a page starts: after the previous page's last row, in the window of the first page's clock. */
type UsagePosition = { after?: [string, string]; now: string }

/** The usage cursor packs `[at, id, now]`. One that isn't ours is a 400. */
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
  const orgId = getCurrentOrganizationId()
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
    // No `deleted_at` filter: a removed agent keeps its name.
    .leftJoin(
      orgAgent,
      and(
        eq(inferenceUsage.provider, agentUsageProvider),
        eq(orgAgent.id, inferenceUsage.model),
        eq(orgAgent.orgId, orgId),
      ),
    )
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
      source:
        provider === agentUsageProvider ? { kind: 'agent', name: agentName ?? model } : { kind: 'model', name: model },
      costNanoUsd: costNanoUsd.toString(),
    })),
    nextCursor: page.nextCursor,
  }
}

/** Turns, tokens and cost of the whole filter. Postgres sums the cost as `numeric`, so the text is exact. */
export const getUsageTotals = async (database: QueryableDatabase, filter: UsageFilter) => {
  const [totals] = await database
    .select({
      turns: sql<number>`count(*)`.mapWith(Number),
      inputTokens: sql<number>`coalesce(sum(${inferenceUsage.promptTokens}), 0)`.mapWith(Number),
      outputTokens: sql<number>`coalesce(sum(${inferenceUsage.completionTokens}), 0)`.mapWith(Number),
      costNanoUsd: sql<string>`coalesce(sum(${inferenceUsage.costNanoUsd}), 0)::text`,
    })
    .from(inferenceUsage)
    .innerJoin(orgMembership, isOrgMember())
    .where(and(...usageFilters(filter, utcNow())))
  return totals
}

/** The org's metered turns for admins: a page of events, and the totals of the same filter. */
export const createUsageAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('usage-admin-routes', auth, database)
    .get(
      '/admin/usage-events',
      ({ query: { cursor, limit, ...filter } }) =>
        listUsageEvents(database, { ...filter, ...decodeUsageCursor(cursor), limit: limit ?? adminPageSize }),
      { query: t.Object({ ...pageQuery, ...usageQuery }) },
    )
    .get('/admin/usage-totals', ({ query }) => getUsageTotals(database, query), { query: t.Object(usageQuery) })
