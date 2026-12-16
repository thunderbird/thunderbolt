/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgAgent, orgProviderConnection } from '@/db/schema'
import { liveOrgAgentsWhere, liveProviderConnectionJoin } from '@/org/access'
import type { OrgHaystackAgentConfig } from '@shared/org-agents'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'

/** Decode the pipeline settings stored in the agent's JSON column. */
export const haystackConfig = z.object({
  pipelineName: z.string(),
  pipelineId: z.string(),
  supportedContent: z.object({ text: z.boolean(), files: z.boolean() }),
}) satisfies z.ZodType<OrgHaystackAgentConfig>

/** Look up a pipeline and its workspace together so a request never mixes connections. */
export const findUsableHaystackAgent = async (database: QueryableDatabase, agentId: string) => {
  const [row] = await database
    .select({ config: orgAgent.config, url: orgProviderConnection.url, secretId: orgProviderConnection.secretId })
    .from(orgAgent)
    .innerJoin(orgProviderConnection, liveProviderConnectionJoin())
    .where(
      and(
        liveOrgAgentsWhere('admin'),
        eq(orgAgent.id, agentId),
        eq(orgAgent.enabled, true),
        isNull(orgAgent.url),
        eq(orgProviderConnection.origin, 'admin'),
        eq(orgProviderConnection.provider, 'haystack'),
      ),
    )
  return row ? { ...row, config: haystackConfig.parse(row.config) } : null
}
