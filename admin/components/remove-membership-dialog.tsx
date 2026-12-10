/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useRef } from 'react'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'

/** Who would leave which group. */
export type PendingMembershipRemoval = { person: string; group: string }

type RemoveMembershipDialogProps = {
  /** The removal waiting for a confirm; null closes the dialog. */
  removal: PendingMembershipRemoval | null
  /** Replaces the default "They leave the group when you save." */
  description?: string
  onCancel: () => void
  onConfirm: () => void
}

/** Asks before a current membership comes off a form; the removal itself still waits for Save. */
export const RemoveMembershipDialog = ({ removal, description, onCancel, onConfirm }: RemoveMembershipDialogProps) => {
  const { t } = useLingui()
  // The last removal shown, so the title stays put while the dialog fades out.
  const shown = useRef(removal)
  if (removal) {
    shown.current = removal
  }
  const { person, group } = shown.current ?? { person: '', group: '' }
  return (
    <ConfirmActionDialog
      open={removal !== null}
      title={t`Remove ${person} from ${group}?`}
      description={description ?? t`They leave the group when you save.`}
      confirmLabel={t`Remove`}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  )
}
