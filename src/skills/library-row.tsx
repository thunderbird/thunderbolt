/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { m } from 'framer-motion'

import { SettingsSelectableRow } from '@/components/settings/settings-list'
import { Switch } from '@/components/ui/switch'
import { isContractSkillId } from '@/defaults/skills'
import type { Skill } from '@/types'
import { skillDisplayName } from './display'
import { OrganizationBadge } from './organization-badge'

/**
 * What a skills list row shows: a member's own skill, an org skill read-only
 * beside them, or an org skill on the admin screen.
 */
export type SkillListItem = Pick<Skill, 'id' | 'name' | 'label' | 'description'>

/**
 * Shared spring transition for the row's own layout shift AND for the
 * surrounding `<m.ul>` / `<m.div>` wrappers in `SkillsList`. They all
 * animate in lockstep — without the shared delay the wrappers would
 * reflow immediately and the Disabled header would slide up underneath
 * the row that's still frozen mid-toggle.
 */
export const skillRowTransition = { type: 'spring', damping: 32, stiffness: 220, mass: 0.85, delay: 0.3 } as const

/**
 * Row used in the Enabled and Disabled sections of `/settings/skills`.
 * Wrapped in `m.li layoutId={skill.id}` so framer-motion animates the row's
 * move between sections when the user toggles enabled state — the row
 * unmounts from one `<ul>` and remounts in the other, and the shared
 * layoutId carries position state across the transition.
 *
 * The animation has a deliberate ~1.2s delay so the row doesn't jump out
 * from under the user's cursor the instant they toggle the switch — they
 * have a moment to register the state change in place before the row
 * settles into its new section.
 */
export const LibraryRow = ({
  skill,
  enabled,
  isActive,
  onSelect,
  onToggleEnabled,
  onEdit,
  onDelete,
  readOnly = false,
}: {
  skill: SkillListItem
  enabled: boolean
  isActive: boolean
  onSelect: (id: string) => void
  onToggleEnabled: (id: string, next: boolean) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
  /** An organization's skill: no switch and no Edit/Remove, only a badge saying where it comes from. */
  readOnly?: boolean
}) => {
  const { t } = useLingui()
  const skillName = skillDisplayName(skill)
  // A contract skill keeps the menu with Edit and Remove greyed out; an org skill has none.
  const contextMenu = isContractSkillId(skill.id)
    ? {}
    : { onEdit: () => onEdit(skill.id), onRemove: () => onDelete(skill.id) }
  const row = (
    <SettingsSelectableRow
      contextMenu={readOnly ? undefined : contextMenu}
      title={skillDisplayName(skill)}
      subtitle={skill.description}
      isSelected={isActive}
      isDimmed={!enabled}
      onSelect={() => onSelect(skill.id)}
      ariaLabel={t`Open ${skillName}`}
      trailingIcon={readOnly && <OrganizationBadge />}
      trailing={
        !readOnly && (
          <Switch
            checked={enabled}
            onCheckedChange={(next) => onToggleEnabled(skill.id, next)}
            aria-label={enabled ? t`Disable ${skillName}` : t`Enable ${skillName}`}
          />
        )
      }
    />
  )

  return (
    <m.li layout layoutId={skill.id} transition={skillRowTransition}>
      {row}
    </m.li>
  )
}
