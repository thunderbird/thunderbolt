/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { invalidateAgentReads } from './use-agent-editor-state'

/** The org's registered agents, the search over them, the open one (`new` while registering), and removing one. */
export const useAgentsPageState = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const page = useResourcePageState()
  const [search, setSearch] = useState('')
  const agents = useQuery({ queryKey: adminQueryKeys.orgAgents.list(), queryFn: () => api.orgAgents.list() })
  const items = agents.data ?? []
  const query = search.trim().toLowerCase()
  const matches = query
    ? items.filter((agent) => `${agent.name} ${agent.description ?? ''}`.toLowerCase().includes(query))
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
    query,
    setSearch,
    selected: items.find((agent) => agent.id === page.selectedId),
    removingName: items.find((agent) => agent.id === page.removeId)?.name ?? '',
    remove,
  }
}
