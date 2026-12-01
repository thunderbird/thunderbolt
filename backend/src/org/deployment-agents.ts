/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgAgent, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { OrgDeploymentAgentConfig } from '@shared/org-agents'
import { and, eq, isNull } from 'drizzle-orm'

/*
 * The agents the deployment ships (Haystack pipelines), imported at startup keyed by their public slug.
 * Admins turn them on or off; `ENABLED_AGENTS` still filters them on every request.
 */

/** A deployment agent's row, joined to a live, enabled connection it runs on. */
export const liveDeploymentAgentsWhere = () =>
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
