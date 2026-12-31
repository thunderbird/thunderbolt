/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQueryClient } from '@tanstack/react-query'
import { memberUsageQueryKey } from '@/org/use-member-usage'
import { adminQueryKeys } from '../../api/query-keys'

/** Refresh admin usage, the audit log and the member's account menu after a quota change. */
export const useRefreshUsage = () => {
  const client = useQueryClient()
  return () =>
    Promise.all(
      [adminQueryKeys.usage.all, adminQueryKeys.auditEvents.all, memberUsageQueryKey].map((queryKey) =>
        client.invalidateQueries({ queryKey }),
      ),
    )
}
