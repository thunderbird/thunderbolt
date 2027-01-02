/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import type { UsageQuery } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { ListSkeleton } from '../../components/list-skeleton'
import { DailyCostChart } from './daily-cost-chart'
import { UsageMemberList } from './usage-member-list'
import { UsageQueryError } from './usage-query-error'
import { UsageSection } from './usage-section'
import { UsageTotals } from './usage-totals'

const topMemberCount = 5

type UsageOverviewProps = { filters: UsageQuery; onViewAllMembers: () => void }

/** The period at a glance: totals over the daily cost by source, and the members who spent the most. */
export const UsageOverview = ({ filters, onViewAllMembers }: UsageOverviewProps) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const report = useQuery({ queryKey: adminQueryKeys.usage.report(filters), queryFn: () => api.usage.report(filters) })
  const topMembers = { ...filters, limit: topMemberCount }
  const members = useQuery({
    queryKey: adminQueryKeys.usage.members(topMembers),
    queryFn: () => api.usage.members(topMembers),
  })

  return (
    <div className="flex flex-col gap-4">
      {report.error ? (
        <UsageQueryError error={report.error} onRetry={() => void report.refetch()} />
      ) : (
        <UsageSection
          title={<Trans>Daily cost by agent</Trans>}
          lead={
            <>
              <UsageTotals report={report.data} variant="hero" />
              <Separator />
            </>
          }
        >
          {report.data ? <DailyCostChart report={report.data} /> : <ListSkeleton variant="flat" />}
        </UsageSection>
      )}
      <UsageSection title={<Trans>Top members</Trans>} description={<Trans>Ranked by cost in the period</Trans>}>
        {members.error ? (
          <UsageQueryError error={members.error} onRetry={() => void members.refetch()} />
        ) : !members.data ? (
          <ListSkeleton variant="flat" />
        ) : members.data.items.length === 0 ? (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>No member used an agent or model in this period.</Trans>
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <UsageMemberList label={t`Top members`} members={members.data.items} filters={filters} />
            <div className="border-t border-border pt-3">
              <Button
                variant="link"
                className="h-auto min-h-[var(--min-touch-height)] px-0 text-foreground has-[>svg]:px-0"
                onClick={onViewAllMembers}
              >
                <Trans>View all members</Trans>
                <ArrowRight aria-hidden className="size-[var(--icon-size-sm)]" />
              </Button>
            </div>
          </div>
        )}
      </UsageSection>
    </div>
  )
}
