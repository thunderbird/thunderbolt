/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import type { OrgPolicyKey } from '@shared/org-policies'
import { t, type TSchema } from 'elysia'
import { getConfigModels } from './builtin-models'
import { getOrgPolicies, updateOrgPolicies } from './policies'
import { orgInvalidRequest } from './resource-secrets'

/** A change to one or more policies: known keys only, each with a value of its type. */
export const orgPolicyPatchSchema = t.Partial(
  t.Object({
    personal_models_allowed: t.Boolean(),
    personal_agents_allowed: t.Boolean(),
    builtin_agent_allowed: t.Boolean(),
    default_model_id: t.Nullable(t.String()),
  } satisfies Record<OrgPolicyKey, TSchema>),
  { additionalProperties: false, minProperties: 1 },
)

/**
 * `GET` and `PATCH /admin/policies`: the org's policies. The boolean ones hide member UI only;
 * `default_model_id` sets the members' default model, and a PATCH refuses an id no member can use.
 */
export const createOrgPolicyAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-policy-admin-routes', auth, database)
    .get('/admin/policies', () => getOrgPolicies(database))
    .patch(
      '/admin/policies',
      async ({ body, user }) => {
        const pick = body.default_model_id
        if (
          typeof pick === 'string' &&
          !(await getConfigModels(database, { isMember: true })).data.some(({ id }) => id === pick)
        ) {
          throw orgInvalidRequest()
        }
        return updateOrgPolicies(database, body, user.id)
      },
      { body: orgPolicyPatchSchema },
    )
