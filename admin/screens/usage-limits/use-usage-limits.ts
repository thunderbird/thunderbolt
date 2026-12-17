/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/**
 * Every limit an admin set, read once for a list and looked up by member or group id. `limits` is undefined
 * until the first read lands, so a row shows no control rather than a wrong "No limit". `error` is set only
 * when that first read failed; a failed refetch keeps the controls it has.
 */
export const useUsageLimits = () => {
  const api = useAdminApi()
  const { data, error, refetch } = useQuery({
    queryKey: adminQueryKeys.usage.limits,
    queryFn: () => api.usageLimits.list(),
  })
  const limits = useMemo(() => {
    if (!data) {
      return undefined
    }
    const members = new Map<string, number>()
    const groups = new Map<string, number>()
    for (const { target, monthlyLimitCents } of data.limits) {
      if (target.kind === 'member') {
        members.set(target.userId, monthlyLimitCents)
      } else {
        groups.set(target.groupId, monthlyLimitCents)
      }
    }
    return {
      memberCents: (userId: string) => members.get(userId) ?? null,
      groupCents: (groupId: string) => groups.get(groupId) ?? null,
    }
  }, [data])
  return { limits, error: data ? null : error, retry: refetch }
}
