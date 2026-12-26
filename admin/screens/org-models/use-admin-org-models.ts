/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { OrgModelCatalogResult, UpdateOrgModelBody } from '@shared/org-models'
import type { AdminApi } from '../../api/client'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** The org's models, and changing or removing one. Each change refetches the list. */
export const useAdminOrgModels = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const list = useQuery({
    queryKey: adminQueryKeys.orgModels.list(),
    queryFn: () => api.orgModels.list(),
  })
  const invalidate = () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.all })
  const update = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateOrgModelBody }) => api.orgModels.update(id, patch),
    onSettled: invalidate,
  })
  const remove = async (id: string) => {
    await api.orgModels.remove(id)
    await invalidate()
  }
  return {
    list,
    items: list.data?.items ?? [],
    pickedModelId: list.data?.pickedModelId ?? null,
    defaultModelId: list.data?.defaultModelId ?? null,
    fallbackModelId: list.data?.fallbackModelId ?? null,
    update,
    remove,
  }
}

/** How long a connection's catalog is kept: each read is a provider call with the stored key. */
const catalogStaleMs = 5 * 60 * 1000

/**
 * The query for a connection's catalog, read on the server, shared by the add panel and the edit
 * form. Only a catalog that read is kept: a provider's refusal (a 200 `{ ok: false }`) is read again
 * next time. A focus never reads it again, since each read is a call with the stored key.
 */
export const orgModelCatalogQuery = (api: AdminApi, providerConnectionId: string) => ({
  queryKey: adminQueryKeys.orgModels.catalog(providerConnectionId),
  queryFn: () => api.orgModels.catalog(providerConnectionId),
  staleTime: (query: { state: { data?: OrgModelCatalogResult } }) => (query.state.data?.ok ? catalogStaleMs : 0),
  refetchOnWindowFocus: false,
  retry: false,
})
