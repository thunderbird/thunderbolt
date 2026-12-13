/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import { createAuthMacro } from '@/auth/elysia-plugin'
import type { db as DbType } from '@/db/client'
import { safeErrorHandler } from '@/middleware/error-handling'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { Elysia } from 'elysia'
import { getAccess } from '@/identity/access'
import { getOrgPolicies } from './policies'
import { listMemberSkills } from './skills'

/**
 * `GET /org/resources`: what the signed-in member may use, which the app copies into local-only tables. An
 * anonymous user gets the default policies (never the org's own) and empty lists. A request with no session, or
 * from a member without access (whose session the identity plugin refuses), is a 401.
 */
export const createOrgMemberRoutes = (auth: Auth, database: typeof DbType) =>
  new Elysia({ name: 'org-member-routes' })
    .onError(safeErrorHandler)
    .use(createAuthMacro(auth))
    .get(
      '/org/resources',
      async ({ user }): Promise<OrgResourcesResponse> => {
        const { adapter } = await auth.$context
        const allowed = !user.isAnonymous && (await getAccess(adapter, user.id)).allowed
        if (!allowed) {
          return {
            policies: orgPolicyDefaults,
            skills: [],
          }
        }
        const [policies, skills] = await Promise.all([getOrgPolicies(database), listMemberSkills(database)])
        return { policies, skills }
      },
      { auth: true },
    )
