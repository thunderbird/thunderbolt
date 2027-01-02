/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ChevronRight } from 'lucide-react'
import { useState, type SyntheticEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageMemberRow, UsageQuery } from '@shared/admin-api'
import { nextMonthStartDayUtc } from '@shared/usage-limits'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { parseUsagePeriod, usagePath } from '../../api/usage-url'
import { ListSkeleton } from '../../components/list-skeleton'
import { StatusBadge } from '../../components/status-badge'
import { MemberUsageMeters, ResetUsageQuota, UsageLimitControl, memberLimitCents } from '../usage-limits'
import { DailyCostChart } from './daily-cost-chart'
import { UsageEventList } from './usage-event-list'
import { UsageQueryError } from './usage-query-error'
import { UsageSection } from './usage-section'
import { UsageSourceTable } from './usage-source-table'
import { UsageTotals } from './usage-totals'

/** Where the member's limit comes from, and when it resets. */
const LimitSource = ({ row }: { row: UsageMemberRow }) => {
  const formatters = useFormatters()
  const cents = memberLimitCents(row)
  if (cents === null) {
    return <Trans>No monthly limit applies to this member.</Trans>
  }
  const limit = formatters.centsUsd(cents)
  // The UTC date of the reset, as a bare day so it reads the same in every time zone.
  const resetsOn = formatters.date(nextMonthStartDayUtc(new Date()))
  const group = row.limit.group?.name ?? ''
  return (
    <>
      {row.limit.memberCents !== null ? (
        <Trans>{limit} per month, set on this member.</Trans>
      ) : (
        <Trans>
          {limit} per month, set by the {group} group.
        </Trans>
      )}{' '}
      <Trans>New turns stop at the limit, except with pipelines. It resets on {resetsOn}.</Trans>
    </>
  )
}

/** The member's spend against each limit that applies, with the control that edits the monthly limit. */
const MemberLimit = ({ row }: { row: UsageMemberRow }) => (
  <UsageSection
    title={<Trans>Limits</Trans>}
    action={
      <UsageLimitControl
        target={{ kind: 'member', userId: row.member.id }}
        name={row.member.name || row.member.email}
        ownCents={row.limit.memberCents}
        groupLimit={row.limit.group}
      />
    }
  >
    <MemberUsageMeters row={row} />
    <ResetUsageQuota key={row.member.id} target={row.member} />
    <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
      <LimitSource row={row} />
    </p>
  </UsageSection>
)

/**
 * The member's turns, folded until asked for: the list loads only once it is open, and its heading counts the turns
 * the report holds. Opening refreshes that report, so the count and the rows describe the same moment.
 */
const MemberTurns = ({ filters, turns }: { filters: UsageQuery; turns: number | undefined }) => {
  const formatters = useFormatters()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const count = turns === undefined ? undefined : formatters.number(turns)

  const refreshReport = async () => {
    const queryKey = adminQueryKeys.usage.report(filters)
    // A report read still on its way would be reused by the refresh, and it may predate turns the list then shows.
    await queryClient.cancelQueries({ queryKey, exact: true })
    await queryClient.invalidateQueries({ queryKey, exact: true })
  }

  const handleToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    const { open: isOpen } = event.currentTarget
    setOpen(isOpen)
    if (isOpen) {
      void refreshReport()
    }
  }

  return (
    <details className="group min-w-0 rounded-xl border border-border" onToggle={handleToggle}>
      <summary className="flex min-h-[var(--min-touch-height)] cursor-pointer list-none items-start gap-3 rounded-xl p-4 hover:bg-accent md:px-6 [&::-webkit-details-marker]:hidden">
        {/* Top-aligned with an offset so it sits beside the title even when the description wraps. */}
        <ChevronRight
          aria-hidden
          className="mt-1 size-[var(--icon-size-sm)] shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <span className="font-semibold">
            {count === undefined ? <Trans>Turns</Trans> : <Trans>Turns ({count})</Trans>}
          </span>
          <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>
              Each turn's time, agent or model, tokens and cost. Usage records never include prompts or replies.
            </Trans>
          </span>
        </span>
      </summary>
      {open && (
        <div className="px-4 pb-4 md:px-6 md:pb-6">
          {/* Keyed by the view, so a new period starts a list of its own: the shared hook would keep the old rows under it. */}
          <UsageEventList key={usagePath(filters)} filters={filters} isFiltered />
        </div>
      )}
    </details>
  )
}

/** One member's usage over the period: their limit, totals, daily cost, cost per source and every turn. */
export const MemberUsageDetail = ({ filters, userId }: { filters: UsageQuery; userId: string }) => {
  const api = useAdminApi()
  const [params] = useSearchParams()
  const query = { ...filters, userId }
  const member = useQuery({ queryKey: adminQueryKeys.usage.members(query), queryFn: () => api.usage.members(query) })
  const report = useQuery({ queryKey: adminQueryKeys.usage.report(query), queryFn: () => api.usage.report(query) })
  const row = member.data?.items[0]
  // The group's name is shown only while its limit is the one that applies, not when the member's own overrides it.
  const inheritedGroup = row?.limit.memberCents === null ? row.limit.group : null

  return (
    <div className="flex flex-col gap-4">
      <Link
        to={usagePath({ from: filters.from, to: filters.to, tab: 'members', period: parseUsagePeriod(params) })}
        className="flex items-center gap-1 self-start text-[length:var(--font-size-sm)] text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-[var(--icon-size-sm)]" aria-hidden />
        <Trans>Usage</Trans>
      </Link>
      {member.error ? (
        <UsageQueryError error={member.error} onRetry={() => void member.refetch()} />
      ) : row ? (
        <>
          <div className="flex min-w-0 flex-col">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-lg font-semibold">{row.member.name || row.member.email}</h2>
              {inheritedGroup && (
                // The badge is a shrink-0 flex item; letting it shrink is what lets the long name truncate.
                <span className="flex min-w-0 max-w-[40%] [&>*]:min-w-0 [&>*]:shrink">
                  <StatusBadge tone="neutral">
                    <span className="truncate" title={inheritedGroup.name}>
                      {inheritedGroup.name}
                    </span>
                  </StatusBadge>
                </span>
              )}
            </div>
            {row.member.name && (
              <p className="truncate text-[length:var(--font-size-sm)] text-muted-foreground">{row.member.email}</p>
            )}
          </div>
          <MemberLimit row={row} />
        </>
      ) : (
        <ListSkeleton variant="flat" />
      )}
      {report.error ? (
        <UsageQueryError error={report.error} onRetry={() => void report.refetch()} />
      ) : (
        <>
          <UsageTotals report={report.data} />
          <UsageSection title={<Trans>Daily cost</Trans>}>
            {report.data ? <DailyCostChart report={report.data} /> : <ListSkeleton variant="flat" />}
          </UsageSection>
          <UsageSection title={<Trans>By agent and model</Trans>}>
            {report.data ? <UsageSourceTable report={report.data} /> : <ListSkeleton variant="flat" />}
          </UsageSection>
        </>
      )}
      <MemberTurns filters={query} turns={report.data?.totals.turns} />
    </div>
  )
}
