/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { inferenceUsage, orgAgent } from '@/db/schema'
import type { MemberGroups } from '@/org/access'
import { type MemberUsage, nextMonthStartUtc } from '@shared/usage-limits'
import { and, eq, sql } from 'drizzle-orm'
import { usageAgentJoin, usageSourceOf } from './admin-usage'
import { effectiveLimitCents, loadMemberUsageLimit, monthStartSql } from './usage-ledger'

/** A member's own settled usage this UTC month, per agent or model, beside the limit that applies to them. */
export const getMemberUsage = async (database: QueryableDatabase, groups: MemberGroups): Promise<MemberUsage> => {
  const [rows, limit] = await Promise.all([
    database
      .select({
        provider: inferenceUsage.provider,
        model: inferenceUsage.model,
        agentName: orgAgent.name,
        turns: sql<number>`count(*)`.mapWith(Number),
        cost: sql<string>`coalesce(sum(${inferenceUsage.costNanoUsd}), 0)::text`,
      })
      .from(inferenceUsage)
      .leftJoin(orgAgent, usageAgentJoin())
      .where(
        and(
          eq(inferenceUsage.userId, groups.userId),
          eq(inferenceUsage.settled, true),
          sql`${inferenceUsage.createdAt} >= ${monthStartSql()}`,
        ),
      )
      .groupBy(inferenceUsage.provider, inferenceUsage.model, orgAgent.name),
    loadMemberUsageLimit(database, groups),
  ])
  // Keyed on the source, not its name: two agents can share a name.
  const costs = new Map<string, { name: string; cost: bigint }>()
  for (const row of rows) {
    const { key, name } = usageSourceOf(row.provider, row.model, row.agentName)
    costs.set(key, { name, cost: (costs.get(key)?.cost ?? 0n) + BigInt(row.cost) })
  }
  const bySource = [...costs.values()]
    .sort((a, b) => (b.cost > a.cost ? 1 : b.cost < a.cost ? -1 : 0))
    .map(({ name, cost }) => ({ name, costNanoUsd: cost.toString() }))
  return {
    monthToDateNanoUsd: bySource.reduce((total, source) => total + BigInt(source.costNanoUsd), 0n).toString(),
    turns: rows.reduce((total, row) => total + row.turns, 0),
    limitCents: effectiveLimitCents(limit),
    bySource,
    resetsAt: nextMonthStartUtc(new Date()).toISOString(),
  }
}
