/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { adminRole, type InvitationRole } from '@shared/admin-api'
import { describedBy, FormField } from '../../components/form-field'
import type { RolePickerState } from './member-rules'

/** Where admin comes from besides the picker, one line each. */
const RoleSourceHint = ({ state }: { state: RolePickerState }) => (
  <>
    {state.hasBootstrapGrant && (
      <span className="block">
        <Trans>Admin from the deployment's bootstrap admin list</Trans>
      </span>
    )}
    {state.groupSources.map((source) => {
      const { groupName } = source
      if (source.from === 'local_group') {
        return (
          <span key={`local:${source.groupId}`} className="block">
            <Trans>Admin through the {groupName} group</Trans>
          </span>
        )
      }
      const { connectionName } = source
      return (
        <span key={`scim:${source.connectionId}:${source.groupId}`} className="block">
          <Trans>
            Admin through the {groupName} group in {connectionName}
          </Trans>
        </span>
      )
    })}
  </>
)

type RolePickerProps = {
  id: string
  state: RolePickerState
  onChange: (role: InvitationRole) => void
}

/** The Role field: Member or Admin, locked on Admin while only a group gives it, naming where admin comes from. */
export const RolePicker = ({ id, state, onChange }: RolePickerProps) => {
  const hint = (state.groupSources.length > 0 || state.hasBootstrapGrant) && <RoleSourceHint state={state} />
  return (
    <FormField id={id} label={<Trans>Role</Trans>} hint={hint}>
      <Select
        value={state.value}
        disabled={state.isLocked}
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
}
