/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ArrowRight } from 'lucide-react'
import { Link } from 'react-router'
import { DetailDivider, DetailPanel } from '@/components/detail-panel'
import { DetailField } from '@/components/settings/detail-field'
import { usagePath } from '../../api/usage-url'
import { AgentAccessSummary } from '../../components/agent-access-summary'
import { ItemActionsMenu, type ItemAction } from '../../components/item-actions'
import { UsageThisMonth } from '../usage-limits'
import { MemberAccessSection } from './member-access-section'
import { MemberGroupList } from './member-group-list'
import { MemberProfileSection } from './member-profile-section'
import { MemberRolesSection } from './member-roles-section'
import { getPurgeState } from './member-rules'
import { MemberSourcesSection } from './member-sources-section'
import type { MemberPanelState } from './use-member-panel-state'
import { useWithBuiltInAgent } from './use-built-in-agent-access'

type MemberViewPanelProps = {
  state: MemberPanelState
  actions: ItemAction[]
  onClose: () => void
}

/**
 * One member, read-only: who they are, whether they can sign in, their roles, sources, groups and
 * the agents they may use.
 */
export const MemberViewPanel = ({ state, actions, onClose }: MemberViewPanelProps) => {
  const { t, i18n } = useLingui()
  const member = state.member.data!
  const memberName = member.name || member.email
  const agents = useWithBuiltInAgent(state.agents.data, member.access.allowed)
  const purgeState = getPurgeState(member, state.selfId, state.connectionStatusById)
  const managedBy = member.idpManaged?.connections.map((connection) => connection.name).join(', ')
  // What the identity provider controls says so in the subtitle, as a built-in skill says it's read-only.
  const subtitle = [
    member.name && member.email,
    managedBy && t`Managed by ${managedBy}`,
    member.requiresSso && t`SSO only`,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <DetailPanel
      title={memberName}
      subtitle={subtitle || undefined}
      onClose={onClose}
      actions={<ItemActionsMenu actions={actions} />}
    >
      <MemberProfileSection member={member} />
      <DetailDivider />
      <MemberAccessSection member={member} />
      {purgeState && !purgeState.available && (
        <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{i18n._(purgeState.reason)}</p>
      )}
      <DetailDivider />
      <MemberRolesSection member={member} />
      <DetailDivider />
      <MemberSourcesSection
        member={member}
        selfId={state.selfId}
        connectionStatusById={state.connectionStatusById}
        detach={state.detach}
      />
      <DetailDivider />
      <DetailField label={<Trans>Groups</Trans>}>
        {member.groups.length === 0 ? (
          <p className="text-base leading-snug text-muted-foreground">
            <Trans>None</Trans>
          </p>
        ) : (
          <MemberGroupList groups={member.groups} />
        )}
      </DetailField>
      <DetailDivider />
      <DetailField label={<Trans>Agents with access</Trans>}>
        <AgentAccessSummary
          items={agents.items}
          error={state.agents.error ?? agents.error}
          empty={<Trans>No agents with access.</Trans>}
        />
      </DetailField>
      <DetailDivider />
      <UsageThisMonth userId={member.userId} name={memberName} />
      <DetailDivider />
      <Link
        to={usagePath({ userId: member.userId })}
        className="inline-flex min-h-[var(--min-touch-height)] w-fit shrink-0 items-center gap-1.5 text-[length:var(--font-size-body)] font-medium text-primary underline"
      >
        <Trans>View usage</Trans>
        <ArrowRight aria-hidden="true" className="size-[var(--icon-size-sm)]" />
      </Link>
    </DetailPanel>
  )
}
