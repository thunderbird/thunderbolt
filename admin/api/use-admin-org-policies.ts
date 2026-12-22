/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { OrgPolicyValues } from '@shared/org-policies'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminQueryKeys } from './query-keys'
import { useAdminApi } from './use-admin-api'

/**
 * The org's policies for the admin screens, and a change to one or more of them. A change writes
 * the answer into the cache, so every screen reading the policies sees it at once.
 */
export const useAdminOrgPolicies = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const policies = useQuery({ queryKey: adminQueryKeys.orgPolicies, queryFn: () => api.orgPolicies.get() })
  const update = useMutation({
    mutationFn: (patch: Partial<OrgPolicyValues>) => api.orgPolicies.update(patch),
    // A read in flight (a focus refetch) would otherwise land after the answer and flip the switch back.
    onMutate: () => queryClient.cancelQueries({ queryKey: adminQueryKeys.orgPolicies }),
    onSuccess: (next) => queryClient.setQueryData(adminQueryKeys.orgPolicies, next),
    // A read that started after `onMutate` could still land stale; read again once the change settles.
    // The default model policy also changes which model the models list marks as the default.
    onSettled: (_next, _error, patch) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgPolicies }),
        'default_model_id' in patch && queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.all }),
      ]),
  })
  return { policies, update }
}
