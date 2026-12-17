/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans } from '@lingui/react/macro'
import { Link } from 'react-router'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageMemberRow, UsageQuery } from '@shared/admin-api'
import { usagePath } from '../../api/usage-url'
import { UsageLimitMeter } from '../../components/usage-limit-meter'
import { memberLimitCents } from '../usage-limits'
import { formatUsageCost } from './usage-cost'

const columns = 'sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_6rem]'

type UsageMemberListProps = { members: UsageMemberRow[]; filters: UsageQuery; label: string }

/** Members by cost, highest first: each row links to the member's usage over the same period. */
export const UsageMemberList = ({ members, filters, label }: UsageMemberListProps) => {
  const formatters = useFormatters()
  return (
    <div className="flex flex-col">
      <div
        aria-hidden
        className={cn('hidden gap-4 pb-1 text-[length:var(--font-size-xs)] text-muted-foreground sm:grid', columns)}
      >
        <span>
          <Trans>Member</Trans>
        </span>
        <span>
          <Trans>Month to date vs limit</Trans>
        </span>
        <span className="text-right">
          <Trans>Cost in period</Trans>
        </span>
      </div>
      <ol aria-label={label} className="flex flex-col divide-y">
        {members.map((row) => {
          const turns = row.turns
          return (
            <li key={row.member.id}>
              <Link
                to={usagePath({ from: filters.from, to: filters.to, userId: row.member.id })}
                className={cn(
                  '-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 rounded-md px-2 py-2.5 hover:bg-accent',
                  columns,
                )}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{row.member.name || row.member.email}</span>
                  <span className="flex min-w-0 gap-x-2 text-[length:var(--font-size-xs)] text-muted-foreground">
                    {row.member.name && <span className="truncate">{row.member.email}</span>}
                    <span className="shrink-0">
                      <Plural value={turns} one="# turn" other="# turns" />
                    </span>
                  </span>
                </span>
                <UsageLimitMeter
                  monthToDateNanoUsd={row.monthToDateNanoUsd}
                  limitCents={memberLimitCents(row)}
                  className="order-last col-span-2 text-[length:var(--font-size-sm)] sm:order-none sm:col-span-1"
                />
                <span className="text-right tabular-nums">{formatUsageCost(formatters, row.costNanoUsd)}</span>
              </Link>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
