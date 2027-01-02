/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useAuth, useHttpClient } from '@/contexts'
import { HttpError } from '@/lib/http'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import type { MemberUsage, MemberUsageResponse } from '@shared/usage-limits'
import { useQuery } from '@tanstack/react-query'

/** How often an open app refreshes the member's usage and a pending request. */
export const refetchIntervalMs = 5 * 60 * 1000

/** Prefix of every member's usage query, for refreshing it without knowing the backend or user. */
export const memberUsageQueryKey = ['org', 'usage'] as const

/**
 * The share the signed-in member has used of each of their limits, or null when the org hides it, the member has no
 * org access, or the backend predates the endpoint. Keyed by backend and user, so a new sign-in never shows the
 * previous member's usage. Refetches on window focus and every few minutes; the account menu refreshes it when it opens.
 */
export const useMemberUsage = (enabled: boolean): MemberUsage | null => {
  const httpClient = useHttpClient()
  const { data: session } = useAuth().useSession()
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const { data } = useQuery({
    queryKey: [...memberUsageQueryKey, cloudUrl, session?.user?.id],
    enabled,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
    queryFn: async (): Promise<MemberUsage | null> => {
      try {
        const body = await httpClient.get('org/usage').json<MemberUsageResponse>()
        return body.usage ?? null
      } catch (error) {
        if (error instanceof HttpError && error.response.status === 404) {
          return null
        }
        throw error
      }
    },
  })
  return data ?? null
}
