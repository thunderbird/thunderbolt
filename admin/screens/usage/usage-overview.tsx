/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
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

/** The period at a glance: totals, the daily cost by source, and the members who spent the most. */
export const UsageOverview = ({ filters, onViewAllMembers }: UsageOverviewProps) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const report = useQuery({ queryKey: adminQueryKeys.usage.report(filters), queryFn: () => api.usage.report(filters) })
  const members = useQuery({
    queryKey: adminQueryKeys.usage.members(filters),
    queryFn: () => api.usage.members(filters),
  })

  return (
    <div className="flex flex-col gap-4">
      {report.error ? (
        <UsageQueryError error={report.error} onRetry={() => void report.refetch()} />
      ) : (
        <>
          <UsageTotals report={report.data} />
          <UsageSection title={<Trans>Daily cost by agent</Trans>}>
            {report.data ? <DailyCostChart report={report.data} /> : <ListSkeleton variant="flat" />}
          </UsageSection>
        </>
      )}
      <UsageSection
        title={<Trans>Top members</Trans>}
        description={<Trans>Ranked by cost in the period</Trans>}
        action={
          <Button size="sm" variant="ghost" onClick={onViewAllMembers}>
            <Trans>View all members</Trans>
          </Button>
        }
      >
        {members.error ? (
          <UsageQueryError error={members.error} onRetry={() => void members.refetch()} />
        ) : !members.data ? (
          <ListSkeleton variant="flat" />
        ) : members.data.members.length === 0 ? (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>No member used an agent or model in this period.</Trans>
          </p>
        ) : (
          <UsageMemberList
            label={t`Top members`}
            members={members.data.members.slice(0, topMemberCount)}
            filters={filters}
          />
        )}
      </UsageSection>
    </div>
  )
}
