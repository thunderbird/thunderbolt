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
import { getOrgPolicies } from './policies'

/**
 * `GET /org/resources`: what the signed-in member may use, which the app copies into local-only tables. An
 * anonymous user gets the default policies (never the org's own). A request with no session, or from a member
 * without access (whose session the identity plugin refuses), is a 401.
 */
export const createOrgMemberRoutes = (auth: Auth, database: typeof DbType) =>
  new Elysia({ name: 'org-member-routes' })
    .onError(safeErrorHandler)
    .use(createAuthMacro(auth))
    .get(
      '/org/resources',
      async ({ user }): Promise<OrgResourcesResponse> => ({
        policies: user.isAnonymous ? orgPolicyDefaults : await getOrgPolicies(database),
      }),
      { auth: true },
    )
