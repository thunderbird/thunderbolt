/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Gauge } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { Button, buttonVariants } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { useFormatters } from '@/i18n/use-formatters'
import { adminPageSize, type UsageLimitView } from '@shared/admin-api'
import { adminPaths } from '../../admin-paths'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { type CursorList, useCursorList } from '../../api/use-cursor-list'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { adminItemLink } from '../../components/use-resource-page-state'
import { MemberLimitsDialog } from '../usage-limits'
import { UsageQueryError } from './usage-query-error'
import { UsageRequests } from './usage-requests'
import { UsageSection } from './usage-section'

/** Where a limit is edited: its member's or its group's panel. */
const editLink = ({ target }: UsageLimitView) =>
  target.kind === 'member'
    ? adminItemLink(adminPaths.members, target.userId)
    : adminItemLink(adminPaths.groups, target.groupId)

/** A React key for a limit, unique across member and group targets. */
const limitKey = ({ target }: UsageLimitView) =>
  target.kind === 'member' ? `member:${target.userId}` : `group:${target.groupId}`

/** One limit: who it is on, the amount, and a link to edit it where it lives. */
const LimitRow = ({ limit }: { limit: UsageLimitView }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const { target } = limit
  const amount = formatters.centsUsd(limit.monthlyLimitCents)
  const name = target.kind === 'member' ? target.name || target.email : target.name
  return (
    <li className="flex min-w-0 items-center gap-3 py-2.5">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{name}</span>
        {target.kind === 'member' && target.name && (
          <span className="truncate text-[length:var(--font-size-xs)] text-muted-foreground">{target.email}</span>
        )}
      </span>
      <span className="shrink-0 tabular-nums">
        <Trans>{amount} per month</Trans>
      </span>
      <Link
        {...editLink(limit)}
        aria-label={t`Edit the limit of ${name}`}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        <Trans>Edit</Trans>
      </Link>
    </li>
  )
}

/** One kind of limit, a page at a time with "Load more"; nothing while it has none. */
const LimitSection = ({ title, label, list }: { title: ReactNode; label: string; list: CursorList<UsageLimitView> }) =>
  list.items.length > 0 && (
    <UsageSection title={title}>
      <ul aria-label={label} className="flex flex-col divide-y">
        {list.items.map((limit) => (
          <LimitRow key={limitKey(limit)} limit={limit} />
        ))}
      </ul>
      <InlineError error={list.error} />
      <LoadMoreFooter hasMore={list.hasMore} isLoading={list.isLoadingMore} onLoadMore={list.loadMore} />
    </UsageSection>
  )

/** The limits of one kind, newest change first, a page at a time. */
const useLimitList = (kind: 'member' | 'group') => {
  const api = useAdminApi()
  return useCursorList({
    queryKey: adminQueryKeys.usage.limits({ kind }),
    fetchPage: (cursor) => api.usageLimits.list({ kind, cursor, limit: adminPageSize }),
  })
}

/** Every limit an admin set, groups first, each linking to the panel that edits it. */
export const UsageLimitsTab = () => (
  <div className="flex flex-col gap-4">
    <UsageRequests />
    <SavedLimits />
  </div>
)

const SavedLimits = () => {
  const { t } = useLingui()
  const groups = useLimitList('group')
  const members = useLimitList('member')
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const failed = [groups, members].find((list) => list.error && list.items.length === 0)

  if (failed) {
    return <UsageQueryError error={failed.error} onRetry={failed.refetch} />
  }
  if (groups.isLoading || members.isLoading) {
    return <ListSkeleton variant="flat" />
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
        <Trans>
          A member's own limit comes first, else the highest limit among their groups. New turns stop at the limit,
          except with pipelines, and it resets on the 1st of each month (UTC).
        </Trans>
      </p>
      <div className="flex flex-wrap gap-2">
        <Link to={adminPaths.groups} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
          <Trans>Set a group limit</Trans>
        </Link>
        <Button variant="outline" size="sm" onClick={() => setIsDialogOpen(true)}>
          <Trans>Set member limits</Trans>
        </Button>
      </div>
      <MemberLimitsDialog open={isDialogOpen} onOpenChange={setIsDialogOpen} />
      {groups.isEmpty && members.isEmpty && <EmptyState icon={Gauge} title={t`No limits yet`} />}
      <LimitSection title={<Trans>Group limits</Trans>} label={t`Group limits`} list={groups} />
      <LimitSection title={<Trans>Member limits</Trans>} label={t`Member limits`} list={members} />
    </div>
  )
}
