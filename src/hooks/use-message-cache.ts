/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase } from '@/contexts'
import { getMessageCache, updateMessageCache } from '@/dal/chat-messages'
import { useQuery } from '@tanstack/react-query'

type UseMessageCacheOptions<T> = {
  /** The message ID to update */
  messageId: string
  /** Array-based cache key (e.g., ['linkPreview', url] or ['weatherForecast', location, region]) - uses camelCase for namespace */
  cacheKey: string[]
  /** Function to fetch the value if not cached */
  fetchFn: () => Promise<T>
  /** Whether the query should run. Defaults to true */
  enabled?: boolean
  /**
   * Whether a value belongs in the message cache. A saved value that fails is treated as missing and
   * fetched again; a fetched value that fails is returned but not saved, so a reload does not rewrite
   * the synced row. Defaults to accepting every value.
   */
  shouldCache?: (value: T) => boolean
}

/**
 * Hook for lazy enrichment of message data.
 *
 * Strategy:
 * 1. Check DB for cached data in message.cache column
 * 2. If cached → return immediately (no external fetch)
 * 3. If not cached → fetch via fetchFn, update DB, return
 * 4. React Query caches in memory for rest of session
 *
 * `shouldCache` keeps values that should not stick (such as an empty result saved by an older build)
 * out of the cache, in both directions.
 *
 * @example
 * ```tsx
 * const { data, isLoading } = useMessageCache({
 *   messageId: message.id,
 *   cacheKey: ['linkPreview', url],
 *   fetchFn: () => loadPreviewMetadata(url, fetchPage, acceptLanguage),
 * })
 * ```
 */
export const useMessageCache = <T>({
  messageId,
  cacheKey,
  fetchFn,
  enabled = true,
  shouldCache = () => true,
}: UseMessageCacheOptions<T>) => {
  const db = useDatabase()
  const storageKey = cacheKey.join('/')

  return useQuery({
    queryKey: ['messageCache', messageId, ...cacheKey],
    queryFn: async () => {
      // 1. Check DB for cached data
      const message = await getMessageCache(db, messageId)

      if (!message) {
        throw new Error(`Message ${messageId} not found`)
      }

      // 2. Check if value is cached
      const cache = message.cache as Record<string, unknown> | null | undefined
      const cached = cache?.[storageKey]

      if (cached !== undefined && cached !== null && shouldCache(cached as T)) {
        return cached as T
      }

      // 3. Not cached - fetch and update DB
      const fetched = await fetchFn()
      if (shouldCache(fetched)) {
        await updateMessageCache(db, messageId, storageKey, fetched)
      }

      return fetched
    },
    enabled,
    staleTime: Infinity, // Once fetched, never refetch
    gcTime: Infinity, // Keep in cache forever
    retry: false, // Don't retry on failure
  })
}
