/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import {
  orgAgentCategories,
  orgAgentDescriptionMaxLength,
  orgAgentNameMaxLength,
  orgAgentUrlMaxLength,
} from '@shared/org-agents'
import { t } from 'elysia'
import { loadMemberGroups } from './access'
import {
  createAdminAgent,
  getAdminAgent,
  listAdminAgents,
  removeAdminAgent,
  reprobeAdminAgent,
  updateAdminAgent,
} from './agents'
import { listConnectionAgentGrants, listLocalGroupAgentGrants, listMemberAgentAccess } from './grants'
import { orgPricesSchema } from './models-routes'

const id = t.String({ maxLength: 255 })
const agentParams = t.Object({ agentId: id })

/** A group to grant: a local group, or a SCIM group by its connection and id. */
const grantTargetSchema = t.Union([
  t.Object({ localGroupId: id }, { additionalProperties: false }),
  t.Object({ identityConnectionId: id, scimGroupId: id }, { additionalProperties: false }),
])

const pipelineField = t.String({ minLength: 1, maxLength: 255, pattern: '\\S' })
const agentFields = {
  haystack: t.Object(
    {
      connectionId: id,
      pipelineName: pipelineField,
      pipelineId: pipelineField,
      files: t.Boolean(),
    },
    { additionalProperties: false },
  ),
  description: t.String({ maxLength: orgAgentDescriptionMaxLength }),
  url: t.String({ maxLength: orgAgentUrlMaxLength }),
  category: t.Union(orgAgentCategories.map((category) => t.Literal(category))),
  grants: t.Array(grantTargetSchema, { maxItems: 200 }),
}

/** The local group whose agent grants to list. */
export const localGroupAgentGrantsQuerySchema = t.Object({ localGroupId: id }, { additionalProperties: false })

/** Every SCIM group of a connection, in one read: SCIM groups are listed a page at a time. */
export const connectionAgentGrantsQuerySchema = t.Object({ identityConnectionId: id }, { additionalProperties: false })

const commonFields = {
  description: t.Optional(agentFields.description),
  category: agentFields.category,
  grants: agentFields.grants,
}
const name = t.String({ maxLength: orgAgentNameMaxLength })

// Named so a body with both endpoints fails each branch instead of being trimmed to fit one.
const absent = t.Optional(t.Never())

/** A server address or a Haystack pipeline. Only a remote server can supply a missing name. */
export const createOrgAgentSchema = t.Union([
  t.Object(
    {
      ...commonFields,
      name: t.Optional(name),
      url: agentFields.url,
      prices: t.Optional(orgPricesSchema),
      haystack: absent,
    },
    { additionalProperties: false },
  ),
  t.Object(
    { ...commonFields, name, haystack: agentFields.haystack, url: absent, prices: absent },
    { additionalProperties: false },
  ),
])

/** A change to an agent: at least one key. */
export const updateOrgAgentSchema = t.Object(
  {
    name: t.Optional(t.String({ minLength: 1, maxLength: orgAgentNameMaxLength })),
    description: t.Optional(agentFields.description),
    url: t.Optional(agentFields.url),
    haystack: t.Optional(agentFields.haystack),
    category: t.Optional(agentFields.category),
    addedGroups: t.Optional(agentFields.grants),
    removedGroups: t.Optional(agentFields.grants),
    enabled: t.Optional(t.Boolean()),
    prices: t.Optional(orgPricesSchema),
  },
  { additionalProperties: false, minProperties: 1 },
)

/**
 * The admin routes for org agents (`origin = 'admin'`) and their group grants. Registering,
 * changing the URL and "Check again" probe the agent and refuse on failure.
 */
export const createOrgAgentAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-agent-admin-routes', auth, database)
    .get('/admin/org-agents', async () => ({ items: await listAdminAgents(database) }))
    .get(
      '/admin/org-agents/grants',
      async ({ query }) => ({
        items:
          'localGroupId' in query
            ? await listLocalGroupAgentGrants(database, query)
            : await listConnectionAgentGrants(database, query),
      }),
      { query: t.Union([localGroupAgentGrantsQuerySchema, connectionAgentGrantsQuerySchema]) },
    )
    // Remove once no released admin build calls this route.
    .get('/admin/org-agents/open-access', () => ({ items: [] }))
    .get(
      '/admin/org-agents/member-access/:userId',
      async ({ params }) => {
        const { adapter } = await auth.$context
        const groups = await loadMemberGroups({ adapter, database }, params.userId)
        return { items: await listMemberAgentAccess(database, groups) }
      },
      { params: t.Object({ userId: id }) },
    )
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
