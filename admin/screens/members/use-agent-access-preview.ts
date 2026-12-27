/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQueries, useQuery } from '@tanstack/react-query'
import type { MemberOrgAgentAccess } from '@shared/org-agents'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { previewAgentAccess } from './agent-access-preview'

type Read<T> = { data: T | undefined; error: Error | null }

/**
 * The "Agents with access" a form previews as its groups change: `base` adjusted for `groups`, each
 * group's grants read as its panel on Groups reads them. `items` is undefined until `base` and every
 * selected group's grants have answered.
 */
export const useAgentAccessPreview = (base: Read<MemberOrgAgentAccess[]>, groups: { id: string; name: string }[]) => {
  const api = useAdminApi()
  const grants = useQueries({
    queries: groups.map((group) => ({
      queryKey: adminQueryKeys.orgGrants.forLocalGroup(group.id),
      queryFn: () => api.orgAgents.listForLocalGroup(group.id),
    })),
  })
  const grantsByGroup = new Map(
    groups.flatMap((group, index) => {
      const data = grants[index].data
      return data ? [[group.id, data] as const] : []
    }),
  )
  return {
    items:
      grantsByGroup.size === groups.length
        ? base.data && previewAgentAccess(base.data, groups, grantsByGroup)
        : undefined,
    error: base.error ?? grants.find((grant) => grant.error)?.error ?? null,
  }
}

/** What someone new reaches before any group, as the server decides it. */
export const useOpenAgentAccess = (): Read<MemberOrgAgentAccess[]> => {
  const api = useAdminApi()
  const agents = useQuery({
    queryKey: adminQueryKeys.orgGrants.openAccess,
    queryFn: () => api.orgAgents.listOpenAccess(),
  })
  return { data: agents.data, error: agents.error }
}
