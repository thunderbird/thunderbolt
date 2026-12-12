/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings, isAgentAllowed } from '@/config/settings'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { inferencePrices, orgAgent, orgProviderConnection } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { OrgAgentPrices, OrgDeploymentAgent, OrgDeploymentAgentConfig } from '@shared/org-agents'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { agentNotFound } from './agents'
import {
  agentPriceColumns,
  agentPriceJoin,
  agentPriceTarget,
  type PriceChange,
  toAgentPrices,
  writePrices,
} from './prices'

/*
 * The agents the deployment ships (Haystack pipelines), imported at startup keyed by their public slug.
 * Admins turn them on or off; `ENABLED_AGENTS` still filters them on every request.
 */

/** A deployment agent's row, joined to a live, enabled connection it runs on. */
const liveDeploymentAgentsWhere = () =>
  and(
    eq(orgAgent.orgId, getCurrentOrganizationId()),
    eq(orgAgent.origin, 'deployment'),
    isNull(orgAgent.deletedAt),
    eq(orgAgent.enabled, true),
    isNull(orgProviderConnection.deletedAt),
    eq(orgProviderConnection.enabled, true),
  )

/**
 * The live, enabled deployment agent with this slug, on a live, enabled connection, or null. The
 * Haystack socket resolves a pipeline through it.
 */
export const findUsableDeploymentAgent = async (database: Pick<QueryableDatabase, 'select'>, slug: string) => {
  const [row] = await database
    .select({ id: orgAgent.id, config: orgAgent.config })
    .from(orgAgent)
    .innerJoin(orgProviderConnection, eq(orgProviderConnection.id, orgAgent.providerConnectionId))
    .where(and(eq(orgAgent.deploymentKey, slug), liveDeploymentAgentsWhere()))
  return row ? { id: row.id, config: row.config as OrgDeploymentAgentConfig } : null
}

const deploymentAgentWhere = (id?: string) =>
  and(
    eq(orgAgent.orgId, getCurrentOrganizationId()),
    eq(orgAgent.origin, 'deployment'),
    isNull(orgAgent.deletedAt),
    id === undefined ? undefined : eq(orgAgent.id, id),
  )

/** Deployment agents with their price, read in one statement. */
const selectDeploymentAgents = (database: QueryableDatabase) =>
  database
    .select({ agent: orgAgent, ...agentPriceColumns })
    .from(orgAgent)
    .leftJoin(inferencePrices, agentPriceJoin())

const toDeploymentAgent = ({
  agent,
  priceInput,
  priceOutput,
}: Awaited<ReturnType<ReturnType<typeof selectDeploymentAgents>['where']>>[number]): OrgDeploymentAgent => ({
  id: agent.id,
  name: agent.name,
  description: agent.description,
  enabled: agent.enabled,
  allowedByEnv: isAgentAllowed(getSettings(), agent.id),
  prices: toAgentPrices(priceInput, priceOutput),
})

/**
 * The deployment's live agents by name, each with its switch, its prices and whether `ENABLED_AGENTS` lets it
 * through.
 */
export const listDeploymentAgents = async (database: QueryableDatabase): Promise<OrgDeploymentAgent[]> => {
  const rows = await selectDeploymentAgents(database)
    .where(deploymentAgentWhere())
    .orderBy(asc(orgAgent.name), asc(orgAgent.id))
  return rows.map(toDeploymentAgent)
}

/** The fields of an `org_agent.updated` event a pipeline change can carry. */
type DeploymentAgentChanges = { enabled?: { from: boolean; to: boolean }; prices?: PriceChange }

/**
 * Turn a deployment agent on or off for every member, set its prices, or both. Any id but a live deployment
 * agent's is a 404 `ORG_AGENT_NOT_FOUND`; a change that changes nothing writes nothing, and one that changes
 * both writes one event.
 */
export const updateDeploymentAgent = (
  database: typeof DbType,
  { id, enabled, prices, actorId }: { id: string; enabled?: boolean; prices?: OrgAgentPrices; actorId: string },
): Promise<OrgDeploymentAgent> =>
  database.transaction(async (tx) => {
    const [row] = await tx.select().from(orgAgent).where(deploymentAgentWhere(id)).for('update')
    if (!row) {
      throw agentNotFound()
    }
    const changes: DeploymentAgentChanges = {}
    if (enabled !== undefined && enabled !== row.enabled) {
      await tx.update(orgAgent).set({ enabled }).where(eq(orgAgent.id, id))
      changes.enabled = { from: row.enabled, to: enabled }
    }
    const priceChange = prices ? await writePrices(tx, agentPriceTarget(id), prices) : null
    if (priceChange) {
      changes.prices = priceChange
    }
    if (Object.keys(changes).length > 0) {
      await insertAuditEvent(tx, {
        action: 'org_agent.updated',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'org_agent', id },
        changes,
      })
    }
    const [updated] = await selectDeploymentAgents(tx).where(deploymentAgentWhere(id))
    return toDeploymentAgent(updated)
  })
