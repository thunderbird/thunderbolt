/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { Gauge } from 'lucide-react'
import { Link } from 'react-router'
import { buttonVariants } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageLimitView } from '@shared/admin-api'
import { centsToNanoUsd } from '@shared/usage-limits'
import { adminPaths } from '../../admin-paths'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { ListSkeleton } from '../../components/list-skeleton'
import { adminItemLink } from '../../components/use-resource-page-state'
import { UsageQueryError } from './usage-query-error'
import { UsageSection } from './usage-section'

/** Where a limit is edited: its member's or its group's panel. */
const editLink = ({ target }: UsageLimitView) =>
  target.kind === 'member'
    ? adminItemLink(adminPaths.members, target.userId)
    : adminItemLink(adminPaths.groups, target.groupId)

const limitKey = ({ target }: UsageLimitView) =>
  target.kind === 'member' ? `member:${target.userId}` : `group:${target.groupId}`

/** One limit: who it is on, the amount, and a link to edit it where it lives. */
const LimitRow = ({ limit }: { limit: UsageLimitView }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const { target } = limit
  const amount = formatters.nanoUsd(centsToNanoUsd(limit.monthlyLimitCents).toString())
  const name = target.kind === 'member' ? target.name || target.email : target.name
  return (
    <li className="flex min-w-0 items-center gap-3 py-2.5">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{name}</span>
        {(target.kind === 'group' || target.name) && (
          <span className="truncate text-[length:var(--font-size-xs)] text-muted-foreground">
            {target.kind === 'member' ? target.email : <Trans>Group</Trans>}
          </span>
        )}
      </span>
      <span className="shrink-0 tabular-nums">
        <Trans>{amount} a month</Trans>
      </span>
      <Link
        {...editLink(limit)}
        aria-label={t`Edit the limit of ${name}`}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        <Trans>Edit</Trans>
      </Link>
    </li>
  )
}

/** Every limit an admin set, groups first, each linking to the panel that edits it. */
export const UsageLimitsTab = () => {
  const { t } = useLingui()
  const api = useAdminApi()
  const limits = useQuery({ queryKey: adminQueryKeys.usage.limits, queryFn: () => api.usageLimits.list() })

  if (limits.error) {
    return <UsageQueryError error={limits.error} onRetry={() => void limits.refetch()} />
  }
  if (!limits.data) {
    return <ListSkeleton variant="flat" />
  }
  const groups = limits.data.limits.filter((limit) => limit.target.kind === 'group')
  const members = limits.data.limits.filter((limit) => limit.target.kind === 'member')

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
        <Trans>
          A member's own limit comes first, else the highest limit among their groups. New turns stop at the limit, and
          it resets on the 1st of each month (UTC).
        </Trans>
      </p>
      {limits.data.limits.length === 0 && (
        <EmptyState
          icon={Gauge}
          title={t`No limits yet`}
          description={<Trans>Set a monthly limit from a member's or a group's panel.</Trans>}
        />
      )}
      {groups.length > 0 && (
        <UsageSection title={<Trans>Group limits</Trans>}>
          <ul aria-label={t`Group limits`} className="flex flex-col divide-y">
            {groups.map((limit) => (
              <LimitRow key={limitKey(limit)} limit={limit} />
            ))}
          </ul>
        </UsageSection>
      )}
      {members.length > 0 && (
        <UsageSection title={<Trans>Member limits</Trans>}>
          <ul aria-label={t`Member limits`} className="flex flex-col divide-y">
            {members.map((limit) => (
              <LimitRow key={limitKey(limit)} limit={limit} />
            ))}
          </ul>
        </UsageSection>
      )}
    </div>
  )
}
