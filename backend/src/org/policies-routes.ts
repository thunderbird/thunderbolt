/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import { type OrgPolicyKey, orgPolicyKeys } from '@shared/org-policies'
import { t } from 'elysia'
import { getOrgPolicies, updateOrgPolicies } from './policies'

/** A change to one or more policies: known keys only, each with a value of its type. */
export const orgPolicyPatchSchema = t.Partial(
  t.Object(
    Object.fromEntries(orgPolicyKeys.map((key) => [key, t.Boolean()])) as Record<
      OrgPolicyKey,
      ReturnType<typeof t.Boolean>
    >,
  ),
  { additionalProperties: false, minProperties: 1 },
)

/** `GET` and `PATCH /admin/policies`: the org's policies, which hide member UI only. */
export const createOrgPolicyAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-policy-admin-routes', auth, database)
    .get('/admin/policies', () => getOrgPolicies(database))
    .patch('/admin/policies', ({ body, user }) => updateOrgPolicies(database, body, user.id), {
      body: orgPolicyPatchSchema,
    })
