/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import type { Invitation } from '@shared/admin-api'
import { InlineError } from '../../components/inline-error'
import { invitationHoldReasonLabels } from './invitation-hold-labels'
import { InvitationJoined } from './invitation-joined'
import { invitationGrantsAdmin } from './member-rules'

type InvitationApplyDialogProps = {
  invitation: Invitation
  isPending: boolean
  error: unknown
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Confirms applying an invitation held for review, as a link review's decision is confirmed: who
 * joined and how, and what the invitation gives them. Stays open with the error when it fails.
 */
export const InvitationApplyDialog = ({
  invitation,
  isPending,
  error,
  onConfirm,
  onCancel,
}: InvitationApplyDialogProps) => {
  const { t, i18n } = useLingui()
  const title = invitation.name || invitation.email
  const groupCount = invitation.groups.length

  return (
    <ConfirmActionDialog
      open
      title={t`Apply the invitation to ${title}?`}
      description={
        <>
          {invitation.joined && (
            <p>
              <InvitationJoined joined={invitation.joined} />
            </p>
          )}
          {invitation.heldReason && <p>{i18n._(invitationHoldReasonLabels[invitation.heldReason])}</p>}
          <p>
            {invitationGrantsAdmin(invitation) ? (
              <Trans>The invitation makes them an admin.</Trans>
            ) : (
              <Trans>The invitation keeps them a member.</Trans>
            )}
          </p>
          {groupCount > 0 && (
            <>
              <p>
                <Plural value={groupCount} one="It adds them to this group:" other="It adds them to these groups:" />
              </p>
              <ul className="list-disc pl-5">
                {invitation.groups.map((group) => (
                  <li key={group.id}>{group.name}</li>
                ))}
              </ul>
            </>
          )}
          <InlineError error={error} className="mt-2" />
        </>
      }
      confirmLabel={t`Apply`}
      isPending={isPending}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  )
}
