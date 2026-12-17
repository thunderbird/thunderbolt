/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { Link } from 'react-router'
import { buttonVariants } from '@/components/ui/button'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageMemberRow, UsageQuery } from '@shared/admin-api'
import { centsToNanoUsd, nextMonthStartDayUtc } from '@shared/usage-limits'
import { adminPaths } from '../../admin-paths'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { usagePath } from '../../api/usage-url'
import { ListSkeleton } from '../../components/list-skeleton'
import { UsageLimitMeter } from '../../components/usage-limit-meter'
import { adminItemLink } from '../../components/use-resource-page-state'
import { memberLimitCents } from '../usage-limits'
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
  const limit = formatters.nanoUsd(centsToNanoUsd(cents).toString())
  // The UTC date of the reset, as a bare day so it reads the same in every time zone.
  const resetsOn = formatters.date(nextMonthStartDayUtc(new Date()))
  const group = row.limit.group?.name ?? ''
  return (
    <>
      {row.limit.memberCents !== null ? (
        <Trans>{limit} a month, set on this member.</Trans>
      ) : (
        <Trans>
          {limit} a month, set by the {group} group.
        </Trans>
      )}{' '}
      <Trans>New turns stop at the limit. It resets on {resetsOn}.</Trans>
    </>
  )
}

/** The member's spend this month against their limit, with a link to edit the limit in their panel. */
const MemberLimit = ({ row }: { row: UsageMemberRow }) => (
  <UsageSection
    title={<Trans>Month to date</Trans>}
    action={
      <Link
        {...adminItemLink(adminPaths.members, row.member.id)}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        <Trans>Edit limit</Trans>
      </Link>
    }
  >
    <UsageLimitMeter monthToDateNanoUsd={row.monthToDateNanoUsd} limitCents={memberLimitCents(row)} />
    <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
      <LimitSource row={row} />
    </p>
  </UsageSection>
)

/** One member's usage over the period: their limit, totals, daily cost, cost per source and every turn. */
export const MemberUsageDetail = ({ filters, userId }: { filters: UsageQuery; userId: string }) => {
  const api = useAdminApi()
  const query = { ...filters, userId }
  const member = useQuery({ queryKey: adminQueryKeys.usage.members(query), queryFn: () => api.usage.members(query) })
  const report = useQuery({ queryKey: adminQueryKeys.usage.report(query), queryFn: () => api.usage.report(query) })
  const row = member.data?.members[0]

  return (
    <div className="flex flex-col gap-4">
      <Link
        to={usagePath({ from: filters.from, to: filters.to, tab: 'members' })}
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
            <h2 className="truncate text-lg font-semibold">{row.member.name || row.member.email}</h2>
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
            {report.data ? <UsageSourceTable sources={report.data.sources} /> : <ListSkeleton variant="flat" />}
          </UsageSection>
        </>
      )}
      <UsageSection title={<Trans>Turns</Trans>}>
        {/* Keyed by the view, so a new period starts a list of its own: the shared hook would keep the old rows under it. */}
        <UsageEventList key={usagePath(query)} filters={query} isFiltered />
      </UsageSection>
    </div>
  )
}
