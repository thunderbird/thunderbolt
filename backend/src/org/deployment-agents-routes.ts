/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import type { OrgDeploymentAgentsResponse } from '@shared/org-agents'
import { t } from 'elysia'
import { orgAgentPricesSchema } from './agents-routes'
import { listDeploymentAgents, updateDeploymentAgent } from './deployment-agents'

/** A change to a pipeline: its switch, its prices or both; at least one. */
export const updateOrgDeploymentAgentBody = t.Object(
  { enabled: t.Optional(t.Boolean()), prices: t.Optional(orgAgentPricesSchema) },
  { additionalProperties: false, minProperties: 1 },
)

/** `GET /admin/deployment-agents` and `PATCH /admin/deployment-agents/:id`: the Haystack pipelines, their switches and prices. */
export const createOrgDeploymentAgentAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-deployment-agent-admin-routes', auth, database)
    .get(
      '/admin/deployment-agents',
      async (): Promise<OrgDeploymentAgentsResponse> => ({ items: await listDeploymentAgents(database) }),
    )
    .patch(
      '/admin/deployment-agents/:id',
      ({ params, body, user }) => updateDeploymentAgent(database, { id: params.id, ...body, actorId: user.id }),
      {
        params: t.Object({ id: t.String({ minLength: 1, maxLength: 200 }) }),
        body: updateOrgDeploymentAgentBody,
      },
    )
