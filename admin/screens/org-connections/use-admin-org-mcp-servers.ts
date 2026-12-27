/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** The org's MCP servers, and turning one on or off or removing it. Each change refetches the list. */
export const useAdminOrgMcpServers = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const list = useQuery({
    queryKey: adminQueryKeys.orgMcpServers.list(),
    queryFn: async () => (await api.orgMcpServers.list()).items,
  })
  const invalidate = () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgMcpServers.all })
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.orgMcpServers.update(id, { enabled }),
    onSettled: invalidate,
  })
  const remove = async (id: string) => {
    await api.orgMcpServers.remove(id)
    await invalidate()
  }
  return { list, items: list.data ?? [], toggle, remove }
}
