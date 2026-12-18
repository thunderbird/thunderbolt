/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Users } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { adminPageSize, type UsageQuery } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { UsageMemberList } from './usage-member-list'
import { UsageQueryError } from './usage-query-error'

/** The members with usage in the period, highest cost first, a page at a time; a row opens the member's usage. */
export const UsageMembersTab = ({ filters }: { filters: UsageQuery }) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const list = useCursorList({
    queryKey: adminQueryKeys.usage.members(filters),
    fetchPage: (cursor) => api.usage.members({ ...filters, cursor, limit: adminPageSize }),
  })

  if (list.isLoading) {
    return <ListSkeleton variant="flat" />
  }
  if (list.error && list.items.length === 0) {
    return <UsageQueryError error={list.error} onRetry={list.refetch} />
  }
  if (list.isEmpty) {
    return <EmptyState icon={Users} title={t`No usage in this period`} />
  }
  return (
    <div className="flex flex-col gap-2">
      <UsageMemberList label={t`Members`} members={list.items} filters={filters} />
      <InlineError error={list.error} />
      <LoadMoreFooter hasMore={list.hasMore} isLoading={list.isLoadingMore} onLoadMore={list.loadMore} />
    </div>
  )
}
