/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageQuery } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { InlineError } from '../../components/inline-error'
import { formatUsageCost } from './usage-cost'

const Total = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-1 rounded-xl border border-border px-4 py-3">
    <dt className="text-[length:var(--font-size-sm)] text-muted-foreground">{label}</dt>
    <dd className="break-words text-xl font-semibold">{children}</dd>
  </div>
)

/** Turns, tokens and cost over every page of the filter, not only the rows loaded. */
export const UsageTotalsSummary = ({ filters }: { filters: UsageQuery }) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const formatters = useFormatters()
  const totals = useQuery({
    queryKey: adminQueryKeys.usage.totals(filters),
    queryFn: () => api.usage.totals(filters),
  })

  if (totals.error) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <InlineError error={totals.error} />
        <Button size="sm" variant="outline" onClick={() => void totals.refetch()}>
          <Trans>Try again</Trans>
        </Button>
      </div>
    )
  }
  const sum = totals.data
  const loading = <Skeleton className="h-6 w-16" />

  return (
    <dl role="group" aria-label={t`Totals`} className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-4">
      <Total label={t`Turns`}>{sum ? formatters.number(sum.turns) : loading}</Total>
      <Total label={t`Input tokens`}>{sum ? formatters.number(sum.inputTokens) : loading}</Total>
      <Total label={t`Output tokens`}>{sum ? formatters.number(sum.outputTokens) : loading}</Total>
      <Total label={t`Cost`}>{sum ? formatUsageCost(formatters, sum.costNanoUsd) : loading}</Total>
    </dl>
  )
}
