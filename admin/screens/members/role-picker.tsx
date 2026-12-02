/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import type { ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { adminRole, type InvitationRole } from '@shared/admin-api'
import { describedBy, FormField } from '../../components/form-field'

type RolePickerProps = {
  id: string
  value: InvitationRole
  onChange: (role: InvitationRole) => void
  disabled?: boolean
  /** Lines under the picker, such as where an admin role it can't change comes from. */
  hint?: ReactNode
}

/** The Role field: Member or Admin. */
export const RolePicker = ({ id, value, onChange, disabled, hint }: RolePickerProps) => (
  <FormField id={id} label={<Trans>Role</Trans>} hint={hint}>
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(role) => onChange(role === adminRole ? adminRole : 'member')}
    >
      <SelectTrigger id={id} aria-describedby={describedBy(id, { hint })} className="w-full md:h-9">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="member">
          <Trans>Member</Trans>
        </SelectItem>
        <SelectItem value={adminRole}>
          <Trans>Admin</Trans>
        </SelectItem>
      </SelectContent>
    </Select>
  </FormField>
)
