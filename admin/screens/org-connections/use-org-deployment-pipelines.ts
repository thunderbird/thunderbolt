/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** The deployment's Haystack pipelines and their switches, and turning one on or off. */
export const useOrgDeploymentPipelines = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const list = useQuery({
    queryKey: adminQueryKeys.orgDeploymentAgents,
    queryFn: async () => (await api.orgDeploymentAgents.list()).items,
  })
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.orgDeploymentAgents.update(id, { enabled }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgDeploymentAgents }),
  })
  return { list, toggle }
}
