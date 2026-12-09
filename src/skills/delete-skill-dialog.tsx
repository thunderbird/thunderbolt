/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'

export const DeleteSkillDialog = ({
  open,
  onOpenChange,
  onConfirm,
  skillName,
  slug,
  confirmDisabled = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  /** Human display name of the skill being deleted. */
  skillName: string
  /** The skill's slug, named in the title so two skills with the same display name can be told apart. */
  slug?: string
  /** Holds the confirm button off, for a host that must not take a click yet. */
  confirmDisabled?: boolean
}) => {
  const { t } = useLingui()

  return (
    <ConfirmActionDialog
      open={open}
      title={slug ? t`Delete ${skillName} (/${slug})?` : t`Delete ${skillName}?`}
      description={t`This will permanently delete the skill. Other skills that reference it may no longer resolve.`}
      confirmLabel={t`Delete skill`}
      confirmDisabled={confirmDisabled}
      onConfirm={onConfirm}
      onCancel={() => onOpenChange(false)}
    />
  )
}
