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
import { ResetUsageQuota } from './reset-usage-quota'
import { UsageLimitControl } from './usage-limit-control'
import { MemberUsageMeters } from './member-usage-meters'

/** A member's panel section: their spend against each limit that applies, and the control that edits the monthly one. */
export const UsageThisMonth = ({ userId, name }: { userId: string; name: string }) => {
  const api = useAdminApi()
  const query = useQuery({
    queryKey: adminQueryKeys.usage.members({ userId }),
    queryFn: () => api.usage.members({ userId }),
  })
  const row = query.data?.items[0]
  const groupName = row?.limit.memberCents != null ? row.limit.group?.name : undefined

  return (
    <DetailField label={<Trans>Usage</Trans>}>
      <InlineError error={query.error} />
      {!row && !query.error && <ListSkeleton rows={1} variant="flat" />}
      {row && (
        <div className="flex flex-col gap-3">
          <MemberUsageMeters row={row} />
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
          <ResetUsageQuota key={userId} target={row.member} />
          {groupName && (
            <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>Overrides the {groupName} group's limit</Trans>
            </p>
          )}
        </div>
      )}
    </DetailField>
  )
}
