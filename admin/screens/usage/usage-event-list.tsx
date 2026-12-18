/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { ChartColumn } from 'lucide-react'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { EmptyState } from '@/components/ui/empty-state'
import { useFormatters } from '@/i18n/use-formatters'
import { adminPageSize, type UsageEvent, type UsageQuery } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'
import { InlineError } from '../../components/inline-error'
import { ListErrorState } from '../../components/list-error-state'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { StatusBadge } from '../../components/status-badge'
import { useHour12 } from '../../components/use-hour12'
import { formatUsageCost } from './usage-cost'

const sourceKindLabels = {
  agent: msg`Agent`,
  model: msg`Model`,
} satisfies Record<UsageEvent['source']['kind'], MessageDescriptor>

/** Metered turns matching `filters`, newest first, a page at a time. */
const useUsageEventList = (filters: UsageQuery) => {
  const api = useAdminApi()
  return useCursorList({
    queryKey: adminQueryKeys.usage.events(filters),
    fetchPage: (cursor) => api.usage.events({ ...filters, cursor, limit: adminPageSize }),
  })
}

/** When it happened: relative, with the full date and time in the tooltip. */
const EventTime = ({ createdAt, hour12 }: { createdAt: string; hour12: boolean }) => {
  const formatters = useFormatters()
  return (
    <time dateTime={createdAt} title={`${formatters.date(createdAt)} ${formatters.time(createdAt, { hour12 })}`}>
      {formatters.relativeTime(createdAt)}
    </time>
  )
}

type UsageEventRowProps = { event: UsageEvent; hour12: boolean; showMember: boolean }

/** A title line (source, its kind, the cost) over a muted line (member, when, tokens), as an audit event reads. */
const UsageEventRow = ({ event, hour12, showMember }: UsageEventRowProps) => {
  const { i18n } = useLingui()
  const formatters = useFormatters()
  const inputTokens = formatters.number(event.inputTokens)
  const outputTokens = formatters.number(event.outputTokens)
  return (
    <li className="flex flex-col gap-0.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <p className="flex min-w-0 flex-1 items-center gap-2 text-[length:var(--font-size-body)] font-medium">
          <span className="truncate">{event.source.name}</span>
          <StatusBadge tone={event.source.kind === 'agent' ? 'info' : 'neutral'}>
            {i18n._(sourceKindLabels[event.source.kind])}
          </StatusBadge>
        </p>
        <span className="shrink-0 tabular-nums text-[length:var(--font-size-body)]">
          {formatUsageCost(formatters, event.costNanoUsd)}
        </span>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 text-[length:var(--font-size-xs)] text-muted-foreground">
        {showMember && <span className="truncate">{event.member.name || event.member.email}</span>}
        <EventTime createdAt={event.createdAt} hour12={hour12} />
        <span className="tabular-nums">
          <Trans>Input: {inputTokens}</Trans>
        </span>
        <span className="tabular-nums">
          <Trans>Output: {outputTokens}</Trans>
        </span>
      </p>
    </li>
  )
}

type UsageEventListProps = { filters: UsageQuery; isFiltered: boolean }

/** The turns matching `filters`, with "Load more"; `isFiltered` picks which empty message shows. */
export const UsageEventList = ({ filters, isFiltered }: UsageEventListProps) => {
  const { t } = useLingui()
  const list = useUsageEventList(filters)
  // Read once here: each read is a settings subscription, and a page holds 50 rows.
  const hour12 = useHour12()

  if (list.isLoading) {
    return <ListSkeleton variant="flat" />
  }
  if (list.error && list.items.length === 0) {
    return <ListErrorState error={list.error} onRetry={list.refetch} />
  }
  if (list.isEmpty) {
    return isFiltered ? (
      <SettingsNoResults>
        <Trans>No matching usage.</Trans>
      </SettingsNoResults>
    ) : (
      <EmptyState icon={ChartColumn} title={t`No usage yet`} />
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col divide-y">
        {list.items.map((event) => (
          // One member's turns leave their name out: every row would repeat it.
          <UsageEventRow key={event.id} event={event} hour12={hour12} showMember={!filters.userId} />
        ))}
      </ul>
      <InlineError error={list.error} />
      <LoadMoreFooter hasMore={list.hasMore} isLoading={list.isLoadingMore} onLoadMore={list.loadMore} />
    </div>
  )
}
