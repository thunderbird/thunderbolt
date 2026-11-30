/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import { orgAgentCategories } from '@shared/org-agents'
import { t } from 'elysia'
import {
  createAdminAgent,
  getAdminAgent,
  listAdminAgents,
  removeAdminAgent,
  reprobeAdminAgent,
  updateAdminAgent,
} from './agents'

const id = t.String({ maxLength: 255 })
const agentParams = t.Object({ agentId: id })

/** A group to grant: a local group, or a SCIM group by its connection and id. */
const grantTargetSchema = t.Union([
  t.Object({ localGroupId: id }, { additionalProperties: false }),
  t.Object({ identityConnectionId: id, scimGroupId: id }, { additionalProperties: false }),
])

const agentFields = {
  description: t.String({ maxLength: 2000 }),
  url: t.String({ maxLength: 2048 }),
  category: t.Union(orgAgentCategories.map((category) => t.Literal(category))),
  grants: t.Array(grantTargetSchema, { maxItems: 200 }),
}

/** A new agent. A blank or missing name takes the agent's own. */
export const createOrgAgentSchema = t.Object(
  {
    name: t.Optional(t.String({ maxLength: 100 })),
    description: t.Optional(agentFields.description),
    url: agentFields.url,
    category: agentFields.category,
    grants: agentFields.grants,
  },
  { additionalProperties: false },
)

/** A change to an agent: at least one key. */
export const updateOrgAgentSchema = t.Object(
  {
    name: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
    description: t.Optional(agentFields.description),
    url: t.Optional(agentFields.url),
    category: t.Optional(agentFields.category),
    grants: t.Optional(agentFields.grants),
    enabled: t.Optional(t.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
)

/**
 * The admin routes for org agents (`origin = 'admin'`) and their group grants. A save that sets a
 * URL probes the agent and refuses on failure.
 */
export const createOrgAgentAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-agent-admin-routes', auth, database)
    .get('/admin/org-agents', async () => ({ items: await listAdminAgents(database) }))
    .post('/admin/org-agents', ({ body, user }) => createAdminAgent(database, body, user.id), {
      body: createOrgAgentSchema,
    })
    .get('/admin/org-agents/:agentId', ({ params }) => getAdminAgent(database, params.agentId), {
      params: agentParams,
    })
    .patch(
      '/admin/org-agents/:agentId',
      ({ params, body, user }) => updateAdminAgent(database, params.agentId, body, user.id),
      { params: agentParams, body: updateOrgAgentSchema },
    )
    .post(
      '/admin/org-agents/:agentId/probe',
      ({ params, user }) => reprobeAdminAgent(database, params.agentId, user.id),
      { params: agentParams },
    )
    .delete(
      '/admin/org-agents/:agentId',
      async ({ params, user, set }) => {
        await removeAdminAgent(database, params.agentId, user.id)
        set.status = 204
      },
      { params: agentParams },
    )
