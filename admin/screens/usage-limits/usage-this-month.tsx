/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { DetailField } from '@/components/settings/detail-field'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { UsageLimitMeter } from '../../components/usage-limit-meter'
import { UsageLimitControl } from './usage-limit-control'
import { memberLimitCents } from './usage-limit-rules'

/** A member's panel section: their spend this month against the limit that applies, and the control that edits it. */
export const UsageThisMonth = ({ userId, name }: { userId: string; name: string }) => {
  const api = useAdminApi()
  const query = useQuery({
    queryKey: adminQueryKeys.usage.members({ userId }),
    queryFn: () => api.usage.members({ userId }),
  })
  const row = query.data?.members[0]

  return (
    <DetailField label={<Trans>Usage this month</Trans>}>
      <InlineError error={query.error} />
      {!row && !query.error && <ListSkeleton rows={1} variant="flat" />}
      {row && (
        <div className="flex flex-col gap-3">
          <UsageLimitMeter monthToDateNanoUsd={row.monthToDateNanoUsd} limitCents={memberLimitCents(row)} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>Monthly limit</Trans>
            </span>
            <UsageLimitControl
              target={{ kind: 'member', userId }}
              name={name}
              ownCents={row.limit.memberCents}
              groupLimit={row.limit.group}
            />
          </div>
        </div>
      )}
    </DetailField>
  )
}
