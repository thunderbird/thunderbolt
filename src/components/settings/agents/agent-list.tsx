/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import type { ReactNode } from 'react'
import type { Agent } from '@/types/acp'
import { SettingsSectionLabel } from '@/components/settings/settings-list'
import { isDeploymentOrgAgent, isOrgAgent } from '@/dal/org-agents'
import { canManageAgent } from './agent-permissions'
import { AgentRow } from './agent-row'

type AgentListProps = {
  /** Unified list from `useAllAgents` (built-in first, then system, then customs). */
  currentUserId?: string | null
  onEditAgent?: (id: string) => void
  onRemoveAgent?: (id: string) => void
  agents: Agent[]
  /** The agent id whose detail is currently open — brightens that row. */
  selectedId?: string | null
  /** Opens the detail panel for the given agent. */
  onOpenAgent: (agent: Agent) => void
  /** Rows of the user's own that aren't agents in the list, such as the CLI, shown last under "Your agents". */
  yourAgentsExtra?: ReactNode
}

/** Whether `agent` is one an org admin registered, rather than one the deployment provides. */
const isAdminOrgAgent = (agent: Agent) => isOrgAgent(agent) && !isDeploymentOrgAgent(agent)

/**
 * The agents list: read-only rows that each open a slide-in detail panel.
 * The list splits into labeled sections — "Your agents" (the built-in
 * Thunderbolt agent + the user's own connected agents), "Organization agents"
 * (registered by the org's admin) and "System agents" (provided by the
 * deployment) — whenever more than one has rows. Otherwise the labels are
 * noise, so the rows render as one flat list.
 */
export const AgentList = ({
  agents,
  selectedId,
  onOpenAgent,
  currentUserId = null,
  onEditAgent,
  onRemoveAgent,
  yourAgentsExtra,
}: AgentListProps) => {
  const yourAgents = agents.filter((a) => a.type === 'built-in' || a.isSystem !== 1)
  const organizationAgents = agents.filter((a) => a.type !== 'built-in' && isAdminOrgAgent(a))
  const systemAgents = agents.filter((a) => a.type !== 'built-in' && a.isSystem === 1 && !isAdminOrgAgent(a))
  const hasYourAgents = yourAgents.length > 0 || Boolean(yourAgentsExtra)
  const showSections =
    [hasYourAgents, organizationAgents.length > 0, systemAgents.length > 0].filter(Boolean).length > 1

  const rows = (list: Agent[]) =>
    list.map((agent) => (
      <AgentRow
        contextMenu={
          canManageAgent(agent, currentUserId)
            ? {
                onEdit: onEditAgent && (() => onEditAgent(agent.id)),
                onRemove: onRemoveAgent && (() => onRemoveAgent(agent.id)),
              }
            : {}
        }
        key={agent.id}
        agent={agent}
        isSelected={selectedId === agent.id}
        onOpen={onOpenAgent}
      />
    ))

  // gap-4 between rows — same rhythm as the models page's card list.
  if (!showSections) {
    return (
      <div className="flex flex-col gap-4" data-testid="agent-list">
        {rows(agents)}
        {yourAgentsExtra}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6" data-testid="agent-list">
      {hasYourAgents && (
        <section className="flex flex-col gap-2" data-testid="agent-section-yours">
          <SettingsSectionLabel>
            <Trans>Your agents</Trans>
          </SettingsSectionLabel>
          <div className="flex flex-col gap-4">
            {rows(yourAgents)}
            {yourAgentsExtra}
          </div>
        </section>
      )}
      {organizationAgents.length > 0 && (
        <section className="flex flex-col gap-2" data-testid="agent-section-organization">
          <SettingsSectionLabel>
            <Trans>Organization agents</Trans>
          </SettingsSectionLabel>
          <div className="flex flex-col gap-4">{rows(organizationAgents)}</div>
        </section>
      )}
      {systemAgents.length > 0 && (
        <section className="flex flex-col gap-2" data-testid="agent-section-system">
          <SettingsSectionLabel>
            <Trans>System agents</Trans>
          </SettingsSectionLabel>
          <div className="flex flex-col gap-4">{rows(systemAgents)}</div>
        </section>
      )}
    </div>
  )
}
