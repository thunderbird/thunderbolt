/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { BrandingResponse, SaveBrandingBody } from '@shared/admin-api'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminQueryKeys } from './query-keys'
import { useAdminApi } from './use-admin-api'

/** The app's config query (`['config', cloudUrl, userId]`), matched by prefix. */
const configQueryKey = ['config'] as const

const fontPollMs = 5000

/** Whether any font is still being downloaded. */
const hasDownloading = (fontStatus: BrandingResponse['fontStatus'] | undefined) =>
  Object.values(fontStatus ?? {}).some((status) => status === 'pending' || status === 'retrying')

/**
 * The org's stored branding for the admin screen, and a save of it. While a font is still downloading the
 * read repeats, and when the last one finishes the app's own config is read again so the admin sees the
 * fonts without waiting for the next sync. A save writes its answer into the cache and refreshes the config
 * for the new logo and fonts.
 */
export const useAdminOrgBranding = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const branding = useQuery({
    queryKey: adminQueryKeys.orgBranding,
    queryFn: async () => {
      const previous = queryClient.getQueryData<BrandingResponse>(adminQueryKeys.orgBranding)
      const next = await api.orgBranding.get()
      if (hasDownloading(previous?.fontStatus) && !hasDownloading(next.fontStatus)) {
        void queryClient.invalidateQueries({ queryKey: configQueryKey })
      }
      return next
    },
    refetchInterval: (query) => (hasDownloading(query.state.data?.fontStatus) ? fontPollMs : false),
  })
  const update = useMutation({
    // Takes the body as a builder so encoding the logos happens inside the pending save.
    mutationFn: async (buildBody: () => Promise<SaveBrandingBody>) => api.orgBranding.update(await buildBody()),
    // A read in flight (a focus refetch) would otherwise land after the answer and show the old values.
    onMutate: () => queryClient.cancelQueries({ queryKey: adminQueryKeys.orgBranding }),
    onSuccess: (next) => {
      queryClient.setQueryData(adminQueryKeys.orgBranding, next)
      void queryClient.invalidateQueries({ queryKey: configQueryKey })
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgBranding }),
  })
  return { branding, update }
}
