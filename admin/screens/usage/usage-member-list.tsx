/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans } from '@lingui/react/macro'
import { Link, useSearchParams } from 'react-router'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageMemberRow, UsageQuery } from '@shared/admin-api'
import { parseUsagePeriod, usagePath } from '../../api/usage-url'
import { UsageLimitMeter } from '../../components/usage-limit-meter'
import { memberLimitCents } from '../usage-limits'
import { formatUsageCost } from './usage-cost'

const columns = 'sm:grid-cols-[2rem_minmax(0,1fr)_minmax(0,15rem)_6rem]'

type UsageMemberListProps = { members: UsageMemberRow[]; filters: UsageQuery; label: string }

/** Members by cost, highest first and numbered: each row links to the member's usage over the same period. */
export const UsageMemberList = ({ members, filters, label }: UsageMemberListProps) => {
  const formatters = useFormatters()
  const [params] = useSearchParams()
  const period = parseUsagePeriod(params)
  return (
    <div className="flex flex-col">
      <div
        aria-hidden
        className={cn(
          'hidden gap-4 border-b border-border pb-2 text-[length:var(--font-size-sm)] text-muted-foreground sm:grid',
          columns,
        )}
      >
        <span>#</span>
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
        {members.map((row, index) => {
          const turns = row.turns
          return (
            <li key={row.member.id}>
              <Link
                to={usagePath({ from: filters.from, to: filters.to, period, userId: row.member.id })}
                className={cn(
                  '-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 rounded-md px-2 py-2.5 text-[length:var(--font-size-body)] hover:bg-accent',
                  columns,
                )}
              >
                {/* The list is ordered, so assistive tech already announces the position. Phones drop it to keep
                    room for the email. */}
                <span aria-hidden className="hidden tabular-nums text-muted-foreground sm:block">
                  {formatters.number(index + 1)}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{row.member.name || row.member.email}</span>
                  <span className="flex min-w-0 gap-x-2 text-[length:var(--font-size-sm)] text-muted-foreground">
                    {row.member.name && <span className="truncate">{row.member.email}</span>}
                    <span className="shrink-0">
                      <Plural value={turns} one="# turn" other="# turns" />
                    </span>
                  </span>
                </span>
                <UsageLimitMeter
                  spentNanoUsd={row.monthToDateNanoUsd}
                  limitCents={memberLimitCents(row)}
                  className="order-last col-span-2 col-start-1 text-[length:var(--font-size-sm)] sm:order-none sm:col-span-1 sm:col-start-auto"
                />
                <span className="text-right font-medium tabular-nums">
                  {formatUsageCost(formatters, row.costNanoUsd)}
                </span>
              </Link>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
