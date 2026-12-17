/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { Users } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import type { UsageQuery } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { ListSkeleton } from '../../components/list-skeleton'
import { UsageMemberList } from './usage-member-list'
import { UsageQueryError } from './usage-query-error'

/** Every member with usage in the period, highest cost first; a row opens the member's usage. */
export const UsageMembersTab = ({ filters }: { filters: UsageQuery }) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const members = useQuery({
    queryKey: adminQueryKeys.usage.members(filters),
    queryFn: () => api.usage.members(filters),
  })

  if (members.error) {
    return <UsageQueryError error={members.error} onRetry={() => void members.refetch()} />
  }
  if (!members.data) {
    return <ListSkeleton variant="flat" />
  }
  if (members.data.members.length === 0) {
    return <EmptyState icon={Users} title={t`No usage in this period`} />
  }
  return <UsageMemberList label={t`Members`} members={members.data.members} filters={filters} />
}
