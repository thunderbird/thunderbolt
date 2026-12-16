/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createClient, type HttpClient } from '@/lib/http'
import { isCurrentServer } from '@/stores/local-settings-store'
import { useConfigStore, type AppConfig } from './config-store'

/** A response without `defaults.models` means the backend could not read them; keep the cached lineup. */
const keepCachedModels = (config: AppConfig): AppConfig => {
  const cached = useConfigStore.getState().config.defaults?.models
  if (config.defaults?.models || !cached) {
    return config
  }
  return { ...config, defaults: { ...config.defaults, models: cached } }
}

/**
 * Fetches the public app config from the backend and updates the config store on success.
 * On failure the store retains its persisted localStorage value, and the config still counts as loaded.
 * @param httpClient - Optional pre-configured client; when omitted, creates an unauthenticated client with `cloudUrl`.
 * @param signal - Aborted when a newer fetch replaced this one; the request is cancelled and its reply never reaches the store.
 */
export const fetchConfig = async (
  cloudUrl: string,
  httpClient?: HttpClient,
  signal?: AbortSignal,
): Promise<AppConfig | null> => {
  if (!cloudUrl) {
    useConfigStore.setState({ config: {}, configLoaded: true, forceUpgrade: false, forceUpgradeMinVersion: undefined })
    return {}
  }
  try {
    const client = httpClient ?? createClient({ prefixUrl: cloudUrl })
    const response = await client.get('config', { timeout: 5_000, signal }).json<AppConfig>()
    if (!isCurrentServer(cloudUrl) || signal?.aborted) {
      return null
    }
    const config = keepCachedModels(response)
    useConfigStore.getState().updateConfig(config)
    return config
  } catch {
    if (!isCurrentServer(cloudUrl) || signal?.aborted) {
      return null
    }
    console.warn('Failed to fetch app config, using cached value')
    // Settled, so the gates stop waiting. Whatever is cached stands, and `{}`
    // already reads as default behaviour (standalone mode keeps its toggle).
    useConfigStore.setState({ configLoaded: true })
    return null
  }
}
