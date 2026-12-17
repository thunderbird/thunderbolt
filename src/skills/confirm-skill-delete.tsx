/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { DeleteSkillDialog } from './delete-skill-dialog'
import { DependentsDialog } from './dependents-dialog'

/**
 * The warning Settings shows before deleting a skill: the dependents warning when other skills mention it, the plain
 * delete confirmation otherwise. Shared so every delete path asks the same question.
 */
export const ConfirmSkillDelete = ({
  open,
  skillName,
  slug,
  dependentCount,
  onConfirm,
  onCancel,
  confirmDisabled = false,
}: {
  open: boolean
  /** Human display name of the skill being deleted. */
  skillName: string
  /** The skill's slug, shown beside the name in the title. */
  slug?: string
  dependentCount: number
  onConfirm: () => void
  onCancel: () => void
  /** Holds the confirm button off, for a host that must not take a click yet. */
  confirmDisabled?: boolean
}) => {
  const onOpenChange = (next: boolean) => {
    if (!next) {
      onCancel()
    }
  }
  return dependentCount > 0 ? (
    <DependentsDialog
      open={open}
      onOpenChange={onOpenChange}
      action="delete"
      targetName={skillName}
      slug={slug}
      dependentCount={dependentCount}
      onConfirm={onConfirm}
      confirmDisabled={confirmDisabled}
    />
  ) : (
    <DeleteSkillDialog
      open={open}
      onOpenChange={onOpenChange}
      onConfirm={onConfirm}
      skillName={skillName}
      slug={slug}
      confirmDisabled={confirmDisabled}
    />
  )
}
