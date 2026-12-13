/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect } from 'react'
import { fetchConfig } from '@/api/config'
import { useDatabase, useHttpClient, type HttpClient } from '@/contexts'
import { getDatabaseInstance } from '@/db/database'
import type { AnyDrizzleDatabase, InitialSyncOutcome } from '@/db/database-interface'
import { isSyncCompleted } from '@/hooks/use-app-initialization'
import { signInSuccessEvent } from '@/hooks/use-credential-events'
import { pickModelsDefaults } from '@/lib/pick-defaults'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { getLocalSetting } from '@/stores/local-settings-store'

const waitForAccountSync = async (): Promise<InitialSyncOutcome> =>
  (await getDatabaseInstance().waitForInitialSync?.()) ?? 'disabled'

/**
 * Fetches `/config` with the current session and applies its models once the initial sync has
 * settled, so the version gate judges the account's rows rather than a partial view of them.
 */
export const refreshConfigModels = async (
  db: AnyDrizzleDatabase,
  httpClient: HttpClient,
  waitForSync: () => Promise<InitialSyncOutcome> = waitForAccountSync,
) => {
  const [config, syncOutcome] = await Promise.all([fetchConfig(getLocalSetting('cloudUrl'), httpClient), waitForSync()])
  const models = pickModelsDefaults(config?.defaults?.models)
  if (!models) {
    return
  }
  await reconcileDefaults(db, { models, initialSyncCompleted: isSyncCompleted(syncOutcome) })
}

/** An in-app sign-in does not re-run initialization, so the account's models are applied here. */
export const useRefreshModelsOnSignIn = () => {
  const db = useDatabase()
  const httpClient = useHttpClient()

  // Legitimate useEffect: window event listener with cleanup.
  useEffect(() => {
    const handler = () => {
      refreshConfigModels(db, httpClient).catch((error) => {
        console.warn('[models] applying the signed-in models failed:', error)
      })
    }
    window.addEventListener(signInSuccessEvent, handler)
    return () => window.removeEventListener(signInSuccessEvent, handler)
  }, [db, httpClient])
}
