/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { asc, eq } from 'drizzle-orm'
import { useDatabase } from '@/contexts'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { orgAgentsTable } from '@/db/tables'
import type { Agent } from '@/types/acp'
import type { OrgAgentCategory } from '@shared/org-agents'

type OrgAgentRow = typeof orgAgentsTable.$inferSelect

/** Query for the org agents the member may use, alpha by name. The table is a copy of `GET /v1/org/resources`. */
export const getAllOrgAgents = (db: AnyDrizzleDatabase) =>
  db.select().from(orgAgentsTable).orderBy(asc(orgAgentsTable.name), asc(orgAgentsTable.id))

/**
 * Lift an org agent row into the unified `Agent` shape. It reads as a system agent, read-only to the
 * member, and carries its category so the session decides what of the member's it gets.
 */
export const orgRowToAgent = (row: OrgAgentRow): Agent => ({
  id: row.id,
  name: row.name,
  type: row.type,
  transport: 'websocket',
  url: row.url,
  description: row.description,
  icon: row.icon,
  isSystem: 1,
  enabled: 1,
  deletedAt: null,
  userId: null,
  orgCategory: row.category,
  orgOrigin: row.origin,
})

/** Whether `agent` is one the org gives the member: only those carry a category. */
export const isOrgAgent = (agent: Pick<Agent, 'orgCategory'>) => agent.orgCategory !== undefined

/**
 * Whether `agent` is an org agent the deployment ships rather than one an admin registered. A row
 * stored before `origin` existed falls back to its type: only a pipeline on this backend's socket is
 * `managed-acp`, so a deployment agent on a URL of its own reads as an admin's until the next refresh.
 */
export const isDeploymentOrgAgent = (agent: Pick<Agent, 'orgCategory' | 'orgOrigin' | 'type'>) =>
  isOrgAgent(agent) && (agent.orgOrigin ? agent.orgOrigin === 'deployment' : agent.type === 'managed-acp')

/** Whether `agent` is an org agent an admin registered, rather than one the deployment ships. */
export const isAdminOrgAgent = (agent: Pick<Agent, 'orgCategory' | 'orgOrigin' | 'type'>) =>
  isOrgAgent(agent) && !isDeploymentOrgAgent(agent)

/** Live hook for the member's org agents, in visual order. */
export const useOrgAgents = (): Agent[] => {
  const db = useDatabase()
  const { data = [] } = useQuery({
    queryKey: ['org-agents'],
    query: toCompilableQuery(getAllOrgAgents(db)),
  })
  return data.map(orgRowToAgent)
}

/** An org agent's category as stored now, or null once the member may no longer use it. */
export const getOrgAgentCategory = async (
  db: AnyDrizzleDatabase,
  agentId: string,
): Promise<OrgAgentCategory | null> => {
  const row = await db
    .select({ category: orgAgentsTable.category })
    .from(orgAgentsTable)
    .where(eq(orgAgentsTable.id, agentId))
    .get()
  return row?.category ?? null
}

/**
 * Whether the member's own skills reach an org agent: only while it is extensible, read fresh so an
 * admin's change applies to the next session or turn. A sealed agent, or one the member may no
 * longer use, gets none. Only an org agent has a category; every other agent takes the skills.
 */
export const orgAgentTakesMemberSkills = async (db: AnyDrizzleDatabase, agentId: string) =>
  (await getOrgAgentCategory(db, agentId)) === 'extensible'
