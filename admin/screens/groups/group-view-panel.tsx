/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { DetailDivider, DetailPanel } from '@/components/detail-panel'
import { DetailField } from '@/components/settings/detail-field'
import { Link } from 'react-router'
import { AgentAccessSummary, grantToAccessItem } from '../../components/agent-access-summary'
import { InlineError } from '../../components/inline-error'
import { ItemActionsMenu, type ItemAction } from '../../components/item-actions'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { adminItemLink } from '../../components/use-resource-page-state'
import { UsageLimitControl, useUsageLimits } from '../usage-limits'
import { UsageQueryError } from '../usage/usage-query-error'
import { GroupSourceBadge } from './group-source-badge'
import type { GroupPanelState } from './use-group-panel-state'

type GroupViewPanelProps = {
  panel: GroupPanelState
  actions: ItemAction[]
  onClose: () => void
}

/**
 * A group, read-only: its description and who is in it, for a synced group the IdP that owns it,
 * and for a local group the agents it is granted.
 */
export const GroupViewPanel = ({ panel, actions, onClose }: GroupViewPanelProps) => {
  const { t } = useLingui()
  const { limits, error: limitsError, retry: retryLimits } = useUsageLimits()
  const group = panel.group.data

  if (!group) {
    return (
      <DetailPanel title={t`Group`} onClose={onClose}>
        {panel.group.error ? <InlineError error={panel.group.error} /> : <ListSkeleton rows={3} variant="flat" />}
      </DetailPanel>
    )
  }

  const { members } = panel
  const connectionName = group.source.kind === 'scim' ? group.source.connection.name : null
  return (
    <DetailPanel title={group.name} onClose={onClose} actions={<ItemActionsMenu actions={actions} />}>
      {connectionName && (
        <div className="flex">
          <GroupSourceBadge source={group.source} />
        </div>
      )}
      {group.description && (
        <>
          <DetailField label={<Trans>Description</Trans>}>
            <p className="whitespace-pre-wrap break-words text-base leading-snug text-foreground">
              {group.description}
            </p>
          </DetailField>
          <DetailDivider />
        </>
      )}
      <DetailField label={<Trans>Members</Trans>}>
        {connectionName && (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>Managed by {connectionName}</Trans>
          </p>
        )}
        <InlineError error={members.error} />
        {members.isLoading && <ListSkeleton rows={2} variant="flat" />}
        {members.isEmpty && (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>No members yet</Trans>
          </p>
        )}
        {members.items.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {members.items.map((member) => (
              <li key={member.userId} className="min-w-0">
                <Link
                  {...adminItemLink('/admin/members', member.userId)}
                  className="break-words text-base leading-snug text-foreground underline"
                >
                  {member.name || member.email}
                </Link>
                {member.name && (
                  <p className="break-words text-[length:var(--font-size-sm)] text-muted-foreground">{member.email}</p>
                )}
              </li>
            ))}
          </ul>
        )}
        <LoadMoreFooter hasMore={members.hasMore} isLoading={members.isLoadingMore} onLoadMore={members.loadMore} />
      </DetailField>
      <DetailDivider />
      <DetailField label={<Trans>Usage limit</Trans>}>
        <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>
            Applies to each member without a limit of their own. A member in several groups gets the highest.
          </Trans>
        </p>
        {limitsError && <UsageQueryError error={limitsError} onRetry={retryLimits} />}
        {limits && (
          // Pulls the ghost trigger's padding out so the amount lines up with the text above it.
          <div className="-ml-2">
            <UsageLimitControl
              target={{ kind: 'group', groupId: group.id }}
              name={group.name}
              ownCents={limits.groupCents(group.id)}
              align="start"
            />
          </div>
        )}
      </DetailField>
      {group.source.kind === 'local' && (
        <>
          <DetailDivider />
          <DetailField label={<Trans>Agents shared with this group</Trans>}>
            <AgentAccessSummary
              items={panel.agents.data?.map(grantToAccessItem)}
              error={panel.agents.error}
              empty={<Trans>No agents shared with this group.</Trans>}
            />
          </DetailField>
        </>
      )}
    </DetailPanel>
  )
}
