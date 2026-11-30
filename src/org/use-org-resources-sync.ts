/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useAuth, useDatabase, useHttpClient } from '@/contexts'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useQuery } from '@tanstack/react-query'
import { fetchAndStoreOrgResources } from './org-resources-sync'

/** How often the org resources are fetched again while the app is open. */
const orgResourcesRefreshIntervalMs = 300_000

type UseOrgResourcesSyncOptions = {
  /** Test seam for the fetch-and-store. */
  sync?: typeof fetchAndStoreOrgResources
}

/**
 * Keep the local-only org tables filled from `GET /v1/org/resources`: on start, on focus, on
 * reconnect and every five minutes, for whoever is signed in (anonymous sessions included). A new
 * user is a new query key, so TanStack aborts the previous user's fetch and its late reply is dropped.
 * The query runs for its side effect, the local tables; nothing reads its data.
 */
export const useOrgResourcesSync = ({ sync = fetchAndStoreOrgResources }: UseOrgResourcesSyncOptions = {}) => {
  const db = useDatabase()
  const http = useHttpClient()
  const { data: session } = useAuth().useSession()
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const userId = session?.user?.id

  useQuery({
    queryKey: ['org', 'resources', cloudUrl, userId],
    queryFn: async ({ signal }) => {
      try {
        return await sync(db, http, signal)
      } catch (error) {
        // Nothing reads the query's error, so a failed write is logged here. A cancelled one isn't.
        if (!signal.aborted) {
          console.error('Failed to store org resources', error)
        }
        throw error
      }
    },
    enabled: !!userId && !!cloudUrl,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: orgResourcesRefreshIntervalMs,
    retry: false,
  })
}
