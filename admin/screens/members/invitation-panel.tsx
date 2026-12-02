/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Link } from 'react-router'
import { DetailPanel } from '@/components/detail-panel'
import { DetailField } from '@/components/settings/detail-field'
import { useFormatters } from '@/i18n/use-formatters'
import { adminRole, type Invitation } from '@shared/admin-api'
import { ItemActionsMenu, type ItemAction } from '../../components/item-actions'
import { adminItemLink } from '../../components/use-resource-page-state'
import { isExpiredInvitation } from './invitation-rules'
import { invitationHoldReasonLabels } from './invitation-hold-labels'
import { InvitationJoined } from './invitation-joined'
import { invitationGrantsAdmin } from './member-rules'

type InvitationPanelProps = {
  invitation: Invitation
  onClose: () => void
  /** The invitation's actions for the ⋯ menu, the same ones its row offers. */
  actions: ItemAction[]
}

/**
 * A pending or revoked invitation: when it was sent, when its link stops working, and the role and
 * groups accepting it grants.
 */
export const InvitationPanel = ({ invitation, onClose, actions }: InvitationPanelProps) => {
  const { t, i18n } = useLingui()
  const formatters = useFormatters()
  const invitedOn = formatters.date(invitation.createdAt)
  const expiresOn = formatters.date(invitation.expiresAt)
  const { email } = invitation

  const status = () => {
    if (invitation.status === 'in_review') {
      return <Trans>Review pending</Trans>
    }
    if (invitation.status === 'revoked') {
      return <Trans>Revoked</Trans>
    }
    return isExpiredInvitation(invitation) ? <Trans>Expired {expiresOn}</Trans> : <Trans>Expires {expiresOn}</Trans>
  }

  return (
    <DetailPanel
      title={invitation.name || invitation.email}
      subtitle={invitation.name ? t`${email} · Invitation` : t`Invitation`}
      onClose={onClose}
      actions={<ItemActionsMenu actions={actions} />}
    >
      <DetailField label={<Trans>Status</Trans>}>
        <p className="text-base leading-snug text-foreground">{status()}</p>
        {invitation.status === 'in_review' && (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            {invitation.heldReason && <>{i18n._(invitationHoldReasonLabels[invitation.heldReason])} </>}
            <Trans>Apply or dismiss it.</Trans>
          </p>
        )}
      </DetailField>
      {invitation.joined && (
        <DetailField label={<Trans>Joined</Trans>}>
          <p className="text-base leading-snug text-foreground">
            <InvitationJoined joined={invitation.joined} />
          </p>
        </DetailField>
      )}
      <DetailField label={<Trans>Invited</Trans>}>
        <p className="text-base leading-snug text-foreground">{invitedOn}</p>
        {invitation.idpOverride && (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>Identity provider override</Trans>
          </p>
        )}
      </DetailField>
      <DetailField label={<Trans>Role</Trans>}>
        <p className="text-base leading-snug text-foreground">
          {invitationGrantsAdmin(invitation) ? <Trans>Admin</Trans> : <Trans>Member</Trans>}
        </p>
        {invitation.role !== adminRole &&
          invitation.groups
            .filter((group) => group.roles.includes(adminRole))
            .map(({ id, name: groupName }) => (
              <p key={id} className="text-[length:var(--font-size-sm)] text-muted-foreground">
                <Trans>Admin through the {groupName} group</Trans>
              </p>
            ))}
      </DetailField>
      <DetailField label={<Trans>Groups</Trans>}>
        {invitation.groups.length === 0 ? (
          <p className="text-base leading-snug text-muted-foreground">
            <Trans>None</Trans>
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {invitation.groups.map((group) => (
              <li key={group.id}>
                <Link {...adminItemLink('/admin/groups', group.id)} className="underline">
                  {group.name}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </DetailField>
    </DetailPanel>
  )
}
