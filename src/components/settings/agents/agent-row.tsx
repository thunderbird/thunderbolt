/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { iconForAgent } from '@/components/agent-icon'
import { cn } from '@/lib/utils'
import type { Agent } from '@/types/acp'
import { AgentListRow } from './agent-list-row'
import { agentProvenanceLine } from './agent-provenance'

type AgentRowProps = {
  contextMenu?: { onEdit?: () => void; onRemove?: () => void }
  agent: Agent
  /** Whether this row's detail panel is open — brightens the row like other
   *  selected list items across the app. */
  isSelected?: boolean
  /** Opens the detail panel. The whole row is the tap target; there are no
   *  inline edit / toggle / delete affordances — management lives in the
   *  detail. */
  onOpen: (agent: Agent) => void
}

/**
 * A single agent list row: icon + name on the primary line, provenance on the
 * secondary line, and a chevron. Every row opens the slide-in detail panel;
 * a disabled custom agent renders dimmed with a "Disabled" suffix so its
 * state stays visible without a switch on the row.
 */
export const AgentRow = ({ agent, isSelected, onOpen, contextMenu }: AgentRowProps) => {
  const { i18n, t } = useLingui()
  const Icon = iconForAgent(agent)
  const disabled = agent.enabled !== 1

  return (
    <AgentListRow
      contextMenu={contextMenu}
      testId={`agent-row-${agent.id}`}
      isSelected={isSelected}
      onOpen={() => onOpen(agent)}
      ariaLabel={t`Open ${agent.name}`}
      isDimmed={disabled}
      icon={
        // The logo reads slightly smaller than the lucide glyphs at equal
        // box size, so it gets a half-step bump.
        <Icon
          className={cn('text-muted-foreground', agent.type === 'built-in' ? 'size-5.5' : 'size-5')}
          aria-hidden="true"
        />
      }
      title={agent.name}
      subtitleTestId={`agent-provenance-${agent.id}`}
      subtitle={
        <>
          {agentProvenanceLine(i18n, agent)}
          {disabled && <> · {t`Disabled`}</>}
        </>
      }
      chevronTestId={`agent-chevron-${agent.id}`}
    />
  )
}
