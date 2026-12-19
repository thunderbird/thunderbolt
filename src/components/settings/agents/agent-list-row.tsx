/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'

import { IconTile } from '@/components/settings/icon-tile'
import { SettingsSelectableRow } from '@/components/settings/settings-list'

type AgentListRowProps = {
  contextMenu?: { onEdit?: () => void; onRemove?: () => void }
  icon: ReactNode
  title: ReactNode
  subtitle: ReactNode
  /** Whether this row's detail panel is open — brightens the row like other
   *  selected list items across the app. */
  isSelected?: boolean
  /** Opens the detail panel. The whole row is the tap target; management
   *  lives in the detail. */
  onOpen: () => void
  ariaLabel: string
  /** Dims the primary line (e.g. a disabled agent). */
  isDimmed?: boolean
  testId?: string
  subtitleTestId?: string
  chevronTestId?: string
  /** A control (e.g. a switch) in its own lane beside the row's tap target; replaces the chevron. */
  trailing?: ReactNode
}

/**
 * The shared list-row anatomy for the agents page: icon tile + name on the
 * primary line, provenance on the secondary line, and a chevron. Backs both
 * `AgentRow` and the Thunderbolt CLI row so the two cannot drift.
 */
export const AgentListRow = ({
  contextMenu,
  icon,
  title,
  subtitle,
  isSelected,
  onOpen,
  ariaLabel,
  isDimmed = false,
  testId,
  subtitleTestId,
  chevronTestId,
  trailing,
}: AgentListRowProps) => (
  <div data-testid={testId}>
    <SettingsSelectableRow
      contextMenu={contextMenu}
      title={title}
      subtitle={<span data-testid={subtitleTestId}>{subtitle}</span>}
      leading={<IconTile>{icon}</IconTile>}
      isSelected={isSelected}
      isDimmed={isDimmed}
      onSelect={onOpen}
      ariaLabel={ariaLabel}
      trailing={trailing}
      trailingIcon={
        trailing ? undefined : (
          <ChevronRight
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
            data-testid={chevronTestId}
          />
        )
      }
    />
  </div>
)
