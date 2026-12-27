/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import type { WaitlistRequest } from '@shared/admin-api'
import { InlineError } from '../../components/inline-error'

type ApproveWaitlistDialogProps = {
  request: WaitlistRequest
  isPending: boolean
  error: unknown
  onConfirm: (request: WaitlistRequest) => void
  onCancel: () => void
}

/** Confirms approving a waitlist request. Stays open with the error when the approval fails. */
export const ApproveWaitlistDialog = ({
  request,
  isPending,
  error,
  onConfirm,
  onCancel,
}: ApproveWaitlistDialogProps) => {
  const { t } = useLingui()
  const email = request.email

  return (
    <ConfirmActionDialog
      open
      title={t`Approve ${email}?`}
      description={
        <>
          <Trans>They'll get an email and can sign in with an email code.</Trans>
          <InlineError error={error} className="mt-2" />
        </>
      }
      confirmLabel={t`Approve`}
      confirmVariant="default"
      isPending={isPending}
      onConfirm={() => onConfirm(request)}
      onCancel={onCancel}
    />
  )
}
