/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { builtInAgent } from '@/defaults/agents'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { invalidateAgentReads } from './use-agent-editor-state'

/**
 * The org's registered agents and the built-in one while the org allows it, the search over them,
 * the open one (`new` while registering), and removing one.
 */
export const useAgentsPageState = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const page = useResourcePageState()
  const [search, setSearch] = useState('')
  const agents = useQuery({ queryKey: adminQueryKeys.orgAgents.list(), queryFn: () => api.orgAgents.list() })
  const items = agents.data ?? []
  const { policies } = useAdminOrgPolicies()
  const searchText = search.trim().toLowerCase()
  const matches = searchText
    ? items.filter((agent) => `${agent.name} ${agent.description ?? ''}`.toLowerCase().includes(searchText))
    : items

  /** Remove an agent; the confirm dialog closes its panel. */
  const remove = async (agentId: string) => {
    await api.orgAgents.remove(agentId)
    await invalidateAgentReads(queryClient)
  }

  return {
    page,
    agents,
    matches,
    searchText,
    setSearch,
    selected: items.find((agent) => agent.id === page.selectedId),
    arePoliciesLoaded: policies.isSuccess,
    showsBuiltIn: policies.data?.builtin_agent_allowed === true && builtInAgent.name.toLowerCase().includes(searchText),
    removingName: items.find((agent) => agent.id === page.removeId)?.name ?? '',
    remove,
  }
}
