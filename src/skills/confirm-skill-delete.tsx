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
  dependentCount,
  onConfirm,
  onCancel,
}: {
  open: boolean
  /** Human display name of the skill being deleted. */
  skillName: string
  dependentCount: number
  onConfirm: () => void
  onCancel: () => void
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
      dependentCount={dependentCount}
      onConfirm={onConfirm}
    />
  ) : (
    <DeleteSkillDialog open={open} onOpenChange={onOpenChange} onConfirm={onConfirm} skillName={skillName} />
  )
}
