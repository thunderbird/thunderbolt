/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** The org's provider connections, and turning one on or off or removing it. Each change refetches the list. */
export const useAdminOrgProviderConnections = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const list = useQuery({
    queryKey: adminQueryKeys.orgConnections.list(),
    queryFn: async () => (await api.orgConnections.list()).items,
  })
  const removed = useQuery({
    queryKey: adminQueryKeys.orgConnections.removed(),
    queryFn: async () => (await api.orgConnections.listRemoved()).items,
  })
  const invalidate = () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all })
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.orgConnections.update(id, { enabled }),
    // Turning a connection off turns its models off, so the models list refetches too.
    onSettled: async () => {
      await invalidate()
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.all })
    },
  })
  const remove = async (id: string) => {
    await api.orgConnections.remove(id)
    await invalidate()
    queryClient.removeQueries({ queryKey: adminQueryKeys.orgModels.catalog(id) })
  }
  return { list, items: list.data ?? [], removed, removedItems: removed.data ?? [], toggle, remove }
}
