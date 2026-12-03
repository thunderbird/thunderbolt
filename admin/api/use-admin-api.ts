/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useConfigStore } from '@/api/config-store'
import { useAuth } from '@/contexts'
import { useHttpClient } from '@/contexts/http-client-context'
import { useMemo } from 'react'
import { useAdminFetch } from './admin-fetch-context'
import { createAdminHttpClient } from './admin-http'
import { getAdminPassSource } from './admin-pass'
import { createAdminApi, type AdminApi } from './client'

/**
 * The admin API, on the admin server the deployment's `/config` names. Its pass is minted with the
 * app's session through the app's HTTP client; the admin requests themselves go through a client
 * of their own. A 403 `ADMIN_REQUIRED`, from the mint or the admin server, reads the session again,
 * so a demoted admin loses the admin UI at once instead of on the next session read.
 */
export const useAdminApi = (): AdminApi => {
  const http = useHttpClient()
  const fetch = useAdminFetch()
  const adminApiUrl = useConfigStore((state) => state.config.adminApiUrl ?? null)
  const { data, refetch } = useAuth().useSession()
  const sessionKey = `${data?.user.id ?? ''}:${data?.session?.id ?? ''}`
  return useMemo(
    () =>
      createAdminApi(createAdminHttpClient(adminApiUrl, getAdminPassSource(http, sessionKey), { fetch }), {
        onAdminRequired: () => void refetch(),
      }),
    [http, fetch, adminApiUrl, sessionKey, refetch],
  )
}
