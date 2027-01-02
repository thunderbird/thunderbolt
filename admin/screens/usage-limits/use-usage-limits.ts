/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { adminPageMaxSize, adminPageSize, type UsageLimitView } from '@shared/admin-api'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import { fetchAllPages } from '../../api/fetch-all-pages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** `ids` in runs of `size`, so a run stays the same as more ids are appended. */
const chunk = (ids: string[], size: number) =>
  Array.from({ length: Math.ceil(ids.length / size) }, (_, index) => ids.slice(index * size, (index + 1) * size))

/** A member's own limit among a run's limits, or null when they have none. */
const ownCents = (limits: UsageLimitView[], userId: string) =>
  limits.find(({ target }) => target.kind === 'member' && target.userId === userId)?.monthlyLimitCents ?? null

/**
 * Every group limit, and the own limits of `userIds`, looked up by group or member id. `userIds` is read a list page
 * (`adminPageSize`) at a time, so loading another page of members reads only that page's limits. `limits` is
 * undefined until the group limits land, and `memberCents` is undefined for a member not read yet, so a row shows
 * no control rather than a wrong "No limit". `error` is set only when a first read failed; a failed refetch
 * keeps the controls it has.
 */
export const useUsageLimits = (userIds: string[] = []) => {
  const api = useAdminApi()
  const groups = useQuery({
    queryKey: adminQueryKeys.usage.limits({ kind: 'group' }),
    queryFn: () => fetchAllPages((cursor) => api.usageLimits.list({ kind: 'group', cursor, limit: adminPageMaxSize })),
  })
  const runs = chunk(userIds, adminPageSize)
  const members = useQueries({
    queries: runs.map((ids) => ({
      queryKey: adminQueryKeys.usage.limits({ kind: 'member', userIds: ids }),
      // A member has at most one own limit, so the run's limits fit one page.
      queryFn: async () => {
        const { items } = await api.usageLimits.list({ kind: 'member', userIds: ids, limit: ids.length })
        return ids.map((userId) => [userId, ownCents(items, userId)] as const)
      },
    })),
  })
  const groupCents = new Map(
    (groups.data ?? []).flatMap(({ target, monthlyLimitCents }) =>
      target.kind === 'group' ? [[target.groupId, monthlyLimitCents] as const] : [],
    ),
  )
  // Every member's last known limit: a search or refetch that starts a new run keeps the controls, and any
  // popover open on one, of the members it still lists while that run loads. Session-scoped: it only grows.
  // The freshest read wins, so an older cached run (an earlier search) never overwrites a newer saved limit.
  const memberCents = useRef(new Map<string, { cents: number | null; readAt: number }>()).current
  for (const { data, dataUpdatedAt } of members) {
    for (const [userId, cents] of data ?? []) {
      if (dataUpdatedAt >= (memberCents.get(userId)?.readAt ?? 0)) {
        memberCents.set(userId, { cents, readAt: dataUpdatedAt })
      }
    }
  }
  const limits = groups.data && {
    memberCents: (userId: string) => memberCents.get(userId)?.cents,
    groupCents: (groupId: string) => groupCents.get(groupId) ?? null,
  }
  const error = (!groups.data && groups.error) || members.find((query) => !query.data && query.error)?.error || null
  const retry = () => {
    void groups.refetch()
    members.forEach((query) => void query.refetch())
  }
  return { limits, error, retry }
}
