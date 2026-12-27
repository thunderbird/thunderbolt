/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { MembershipList } from '../../components/membership-list'
import type { DraftMember } from './use-group-form-state'

type GroupMemberListProps = {
  members: DraftMember[]
  /** Each row gets a remove button when given. */
  onRemove?: (userId: string) => void
  /** Turns the remove buttons off, as while a save is in flight. */
  disabled?: boolean
}

/** A group's members, by name with their email under it. */
export const GroupMemberList = ({ members, onRemove, disabled }: GroupMemberListProps) => {
  const { t } = useLingui()
  return (
    <MembershipList
      items={members.map((member) => ({ id: member.userId, label: member.label, detail: member.detail }))}
      onRemove={onRemove}
      removeLabel={(member) => t`Remove ${member.label} from the group`}
      disabled={disabled}
    />
  )
}
