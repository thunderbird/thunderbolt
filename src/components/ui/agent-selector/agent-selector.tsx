/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { SearchableMenu, searchableMenuRowClass, type SearchableMenuItem } from '@/components/ui/searchable-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useHaptics } from '@/hooks/use-haptics'
import { cn } from '@/lib/utils'
import type { Agent } from '@/types/acp'
import { iconForAgent } from '@/components/agent-icon'
import { mobileHeaderControlFillClass } from '@/components/ui/modal-styles'
import { ChevronDown, CircleOff } from 'lucide-react'
import { useMemo, useState } from 'react'

export type AgentSelectorProps = {
  /** `null` selects the `noDefault` item. */
  selectedAgent: Agent | null
  agents: Agent[]
  onSelect: (agent: Agent) => void
  onAddAgent?: () => void
  disabled?: boolean
  /** Collapses the trigger into a circular icon-only button (the mobile
   *  header's top-right control, matching the sidebar toggle's muted circle).
   *  The label and paddings transition, so toggling this mid-mount morphs the
   *  pill smoothly instead of swapping shapes. */
  collapsed?: boolean
  /** Share the mobile header capsule's background when docked beside the project. */
  mobileJoined?: boolean
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  /** Adds a first "unset" item (project defaults); selecting it calls `onSelect` instead of picking an agent. */
  noDefault?: { label: string; onSelect: () => void }
}

type AgentItemData = {
  agent?: Agent
}

// Sentinel item id for "No default"; kept apart from real agent ids.
const noDefaultItemId = 'no-default'

const toMenuItem = (agent: Agent): SearchableMenuItem<AgentItemData> => {
  const Icon = iconForAgent(agent)
  return {
    id: agent.id,
    label: agent.name,
    // The logo reads slightly smaller than the lucide glyphs at equal box
    // size, so it gets a half-step bump.
    icon: <Icon className={cn('text-muted-foreground', agent.type === 'built-in' ? 'size-4' : 'size-3.5')} />,
    data: { agent },
  }
}

/** Compact item renderer — label-only rows (no descriptions) at
 *  `--font-size-body` (16px mobile / 14px desktop) so the menu stays tight. */
const renderAgentItem = (item: SearchableMenuItem<AgentItemData>, isSelected: boolean) => (
  <div className={cn(searchableMenuRowClass, isSelected ? 'bg-accent' : 'hover:bg-accent/50')}>
    {item.icon && <span className="flex-shrink-0">{item.icon}</span>}
    <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
  </div>
)

/** Flatten agents into one unlabeled list. Order mirrors `composeAllAgents`:
 *  Built-in → System (the org's agents among them) → Custom — no section
 *  headers, the flavors just read as one continuous menu. A "No default" item
 *  is prepended when `noDefaultLabel` is given. */
export const buildAgentItems = (agents: Agent[], noDefaultLabel?: string): SearchableMenuItem<AgentItemData>[] => {
  const builtIn: SearchableMenuItem<AgentItemData>[] = []
  const system: SearchableMenuItem<AgentItemData>[] = []
  const custom: SearchableMenuItem<AgentItemData>[] = []

  for (const agent of agents) {
    const item = toMenuItem(agent)
    if (agent.type === 'built-in') {
      builtIn.push(item)
    } else if (agent.isSystem === 1) {
      system.push(item)
    } else {
      custom.push(item)
    }
  }

  const noDefaultItem: SearchableMenuItem<AgentItemData>[] = noDefaultLabel
    ? [
        {
          id: noDefaultItemId,
          label: noDefaultLabel,
          icon: <CircleOff className="size-3.5 text-muted-foreground" />,
        },
      ]
    : []

  return [...noDefaultItem, ...builtIn, ...system, ...custom]
}

export const AgentSelector = ({
  selectedAgent,
  agents,
  onSelect,
  onAddAgent,
  disabled = false,
  collapsed = false,
  mobileJoined = false,
  side,
  align,
  noDefault,
}: AgentSelectorProps) => {
  const { t } = useLingui()
  const items = useMemo(() => buildAgentItems(agents, noDefault?.label), [agents, noDefault?.label])

  const [open, setOpen] = useState(false)
  // Radix keeps a tooltip's open state even while its content isn't rendered, so
  // a focus or hover from before the reply (picking an agent returns focus to
  // the trigger) would pop the "cannot change" hint the instant a chat starts.
  // Only an open request made while the trigger is dimmed counts.
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const { triggerSelection } = useHaptics()

  // One agent and no way to add another leaves nothing to choose, so the
  // trigger renders as a plain label: no chevron, no menu, and no dimming
  // while a reply streams, since there is no switch to hold back. Minimal mode
  // never renders the selector at all (see `Header`).
  //
  // That only holds when the sole available agent is the selected one. An
  // existing chat can still hold the built-in fallback it was given before
  // hosted-agent discovery finished (discovery skips existing chats), so with
  // the hosted agent as the only agent on offer the menu stays as the one way
  // to switch. The chat's agent is deliberately not switched
  // for the user: that is a persisted write.
  const soleAgentIsOther = agents.length === 1 && agents[0].id !== selectedAgent?.id
  const isLabel = !soleAgentIsOther && agents.length <= 1 && !onAddAgent && !noDefault
  const dimmed = disabled && !isLabel
  // The tooltip is controlled, so Radix won't report a close that its `open` prop already shows.
  // Clear the request here, or a hover from this reply would reopen the hint at the next one.
  if (!dimmed && tooltipOpen) {
    setTooltipOpen(false)
  }

  const handleAgentChange = (_id: string, item: SearchableMenuItem<AgentItemData>) => {
    triggerSelection()
    const agent = item.data?.agent
    if (!agent) {
      noDefault?.onSelect()
      return
    }
    onSelect(agent)
  }

  const renderTrigger = (selected: SearchableMenuItem<AgentItemData> | undefined, isOpen: boolean) => {
    const triggerAgent = selected?.data?.agent ?? selectedAgent
    const Icon = triggerAgent ? iconForAgent(triggerAgent) : CircleOff
    const triggerInner = (
      <div
        data-testid="agent-selector-trigger"
        aria-disabled={dimmed}
        className={cn(
          'group relative h-[var(--touch-height-sm)] max-w-[50vw] text-[length:var(--font-size-body)] max-md:h-[var(--touch-height-lg)] md:max-w-none',
          collapsed ? 'pointer-events-none' : 'pointer-events-auto',
          isLabel && 'cursor-default',
          dimmed && 'opacity-60 cursor-not-allowed',
          !isLabel && !dimmed && 'cursor-pointer',
        )}
      >
        {/* The fixed-width labeled pill is never resized. On mobile it simply
            fades away while its parent slides right, avoiding all per-frame
            layout work and truncation artifacts. It remains in flow (and
            therefore keeps the trigger width stable) while transparent. */}
        <div
          data-testid="agent-selector-pill"
          className={cn(
            'relative z-10 flex h-full items-center rounded-full px-4 transition-[opacity,background-color,color] duration-150 motion-reduce:transition-none md:px-3',
            mobileHeaderControlFillClass,
            collapsed ? 'opacity-0' : 'opacity-100',
            !dimmed && isOpen
              ? 'bg-secondary'
              : !collapsed &&
                  !isLabel &&
                  'hover:bg-accent max-md:group-active:bg-muted-foreground/20 dark:hover:bg-secondary/50',
          )}
        >
          <Icon
            className={cn(
              'max-w-none shrink-0 text-muted-foreground',
              triggerAgent?.type === 'built-in' ? 'size-4' : 'size-3.5',
            )}
          />
          <span className="min-w-0 truncate pl-2 font-medium text-muted-foreground">
            {selected?.label ?? selectedAgent?.name}
          </span>
          {/* Hidden on mobile: the menu opens as an animated card there, so the
              chevron affordance is redundant. */}
          {!isLabel && (
            <ChevronDown
              className={cn(
                'ml-2 size-3.5 shrink-0 text-muted-foreground transition-transform max-md:hidden',
                !dimmed && isOpen && 'rotate-180',
              )}
            />
          )}
        </div>

        {/* Crossfade the fixed-width pill with the circle. When collapsed, only
            this visible circle accepts taps; the transparent pill lets them
            through to the project control below it. */}
        <div
          aria-hidden="true"
          data-testid="agent-selector-collapsed-circle"
          className={cn(
            'pointer-events-none absolute right-0 top-0 z-0 flex size-[var(--touch-height-lg)] items-center justify-center rounded-full transition-opacity duration-150 motion-reduce:transition-none max-md:group-active:bg-muted-foreground/20 md:hidden',
            mobileHeaderControlFillClass,
            collapsed ? 'pointer-events-auto opacity-100' : 'opacity-0',
            mobileJoined &&
              'max-md:rounded-l-full max-md:rounded-r-none max-md:bg-transparent max-md:dark:bg-transparent max-md:backdrop-blur-none max-md:group-hover:bg-muted-foreground/10',
          )}
        >
          <Icon className="max-w-none size-[var(--icon-size-default)] text-muted-foreground" />
        </div>
      </div>
    )

    // Keep the wrapper mounted when `disabled` changes on send; remounting the
    // trigger would cancel its slide and crossfade.
    return (
      <TooltipProvider>
        <Tooltip open={dimmed && tooltipOpen} onOpenChange={(next) => setTooltipOpen(dimmed && next)}>
          <TooltipTrigger asChild>{triggerInner}</TooltipTrigger>
          {dimmed && (
            <TooltipContent side="bottom">
              <Trans>Cannot change agent during reply</Trans>
            </TooltipContent>
          )}
        </Tooltip>
      </TooltipProvider>
    )
  }

  const footerAction = onAddAgent ? { label: t`Add Agent`, onAction: onAddAgent } : undefined

  if (isLabel) {
    return renderTrigger(undefined, false)
  }

  return (
    <SearchableMenu
      items={items}
      value={selectedAgent?.id ?? noDefaultItemId}
      onValueChange={handleAgentChange}
      searchable={agents.length > 10}
      searchPlaceholder={t`Search agents`}
      emptyMessage={t`No agents found`}
      mobileTitle={t`Choose agent`}
      showDesktopTitle
      mobileSide="top"
      trigger={renderTrigger}
      renderItem={renderAgentItem}
      footerAction={footerAction}
      width={240}
      maxHeight={300}
      side={side}
      align={align}
      open={disabled ? false : open}
      onOpenChange={(next) => {
        if (disabled) {
          return
        }
        setOpen(next)
      }}
    />
  )
}
