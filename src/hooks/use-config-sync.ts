/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useQuery } from '@tanstack/react-query'
import { fetchConfig } from '@/api/config'
import { useAuth, useDatabase, useHttpClient, type HttpClient } from '@/contexts'
import { getDatabaseInstance } from '@/db/database'
import type { AnyDrizzleDatabase, InitialSyncOutcome } from '@/db/database-interface'
import { isSyncCompleted } from '@/hooks/use-app-initialization'
import { pickModelsDefaults } from '@/lib/pick-defaults'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { getLocalSetting, useLocalSettingsStore } from '@/stores/local-settings-store'

/** How often `/config` is fetched again; TanStack pauses the interval while the app is hidden. */
const configRefreshIntervalMs = 300_000

const waitForAccountSync = async (): Promise<InitialSyncOutcome> =>
  (await getDatabaseInstance().waitForInitialSync?.()) ?? 'disabled'

type RefreshConfigModelsOptions = {
  waitForSync?: () => Promise<InitialSyncOutcome>
  /** Aborted when a newer refresh replaced this one; its lineup is then not applied. */
  signal?: AbortSignal
}

/**
 * Fetches `/config` with the current session and applies its models once the initial sync has
 * settled, so the version gate judges the account's rows rather than a partial view of them.
 */
export const refreshConfigModels = async (
  db: AnyDrizzleDatabase,
  httpClient: HttpClient,
  { waitForSync = waitForAccountSync, signal }: RefreshConfigModelsOptions = {},
) => {
  const [config, syncOutcome] = await Promise.all([
    fetchConfig(getLocalSetting('cloudUrl'), httpClient, signal),
    waitForSync(),
  ])
  const models = pickModelsDefaults(config?.defaults?.models)
  if (!models || signal?.aborted) {
    return
  }
  await reconcileDefaults(db, { models, initialSyncCompleted: isSyncCompleted(syncOutcome) })
}

type UseConfigSyncOptions = {
  /** Test seam for the fetch-and-apply. */
  refresh?: typeof refreshConfigModels
}

/**
 * Keep `/config` current: on mount, when the app becomes visible, on reconnect and every five
 * minutes, so an admin's change to the models or the deployment's flags reaches an open app. The
 * session is part of the key, so signing in or out fetches the lineup that caller may use. A lineup
 * that isn't newer than the one applied leaves the device alone. The query runs for its side effect,
 * the config store and the models table; nothing reads its data.
 */
export const useConfigSync = ({ refresh = refreshConfigModels }: UseConfigSyncOptions = {}) => {
  const db = useDatabase()
  const http = useHttpClient()
  const { data: session, isPending } = useAuth().useSession()
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const userId = session?.user?.id ?? null

  useQuery({
    queryKey: ['config', cloudUrl, userId],
    queryFn: async ({ signal }) => {
      try {
        await refresh(db, http, { signal })
        return null
      } catch (error) {
        console.warn('[config] applying the refreshed models failed:', error)
        throw error
      }
    },
    enabled: !isPending && !!cloudUrl,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: configRefreshIntervalMs,
    retry: false,
  })
}
