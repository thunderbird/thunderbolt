/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** The built-in models and their switches, and turning one on or off for everyone. Each change refetches the list. */
export const useCatalogModels = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const list = useQuery({
    queryKey: adminQueryKeys.catalogModels,
    queryFn: async () => (await api.orgCatalogModels.list()).items,
  })
  const toggle = useMutation({
    mutationFn: ({ slug, enabled }: { slug: string; enabled: boolean }) =>
      api.orgCatalogModels.update(slug, { enabled }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.catalogModels }),
  })
  return { list, toggle }
}
