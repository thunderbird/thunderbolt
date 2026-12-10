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
import { loadMemberGroups } from './access'
import { listMemberAgents } from './agents'
import { listMemberMcpServers } from './mcp-servers'
import { listDisabledBuiltinModels } from './builtin-models'
import { listMemberModels } from './models'
import { getOrgPolicies } from './policies'
import { listMemberSkills } from './skills'

/**
 * `GET /org/resources`: what the signed-in member may use, which the app copies into local-only
 * tables. An anonymous user gets the built-in models they may not use, the default policies (never the org's
 * own), the org models open to everyone and empty lists. A request with no session, or from a member without access (whose session the
 * identity plugin refuses), is a 401.
 */
export const createOrgMemberRoutes = (auth: Auth, database: typeof DbType) =>
  new Elysia({ name: 'org-member-routes' })
    .onError(safeErrorHandler)
    .use(createAuthMacro(auth))
    .get(
      '/org/resources',
      async ({ user, request }): Promise<OrgResourcesResponse> => {
        const { adapter } = await auth.$context
        const groups = user.isAnonymous ? null : await loadMemberGroups({ adapter, database }, user.id)
        if (!groups) {
          return {
            policies: orgPolicyDefaults,
            disabledCatalogModels: await listDisabledBuiltinModels(database, { isMember: false }),
            models: await listMemberModels(database, null),
            mcpServers: [],
            skills: [],
            agents: [],
          }
        }
        const [disabledCatalogModels, policies, models, mcpServers, skills, agents] = await Promise.all([
          listDisabledBuiltinModels(database, { isMember: true }),
          getOrgPolicies(database),
          listMemberModels(database, groups),
          listMemberMcpServers(database, groups),
          listMemberSkills(database, groups),
          listMemberAgents(database, groups, request),
        ])
        return { policies, disabledCatalogModels, models, mcpServers, skills, agents }
      },
      { auth: true },
    )
