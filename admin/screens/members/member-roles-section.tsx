/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { DetailField } from '@/components/settings/detail-field'
import { adminRole, type AdminMember, type MemberRoleSource } from '@shared/admin-api'
import { MemberAdminSignIn } from './member-admin-sign-in'
import { isAdmin } from './member-rules'

/** Where one role comes from: a direct grant or the bootstrap. */
const RoleOrigin = ({ source }: { source: MemberRoleSource }) =>
  source.from === 'bootstrap' ? <Trans>Bootstrap admin</Trans> : <Trans>Granted by an admin</Trans>

/** The member's roles, each with where it comes from, and how an admin among them signs in. */
export const MemberRolesSection = ({ member }: { member: AdminMember }) => (
  <DetailField label={<Trans>Roles</Trans>}>
    <ul className="flex flex-col gap-2">
      {member.roles.map((source) => (
        <li key={`${source.role}-${source.from}`} className="flex flex-col">
          <span className="text-base leading-snug text-foreground">
            {source.role === adminRole ? <Trans>Admin</Trans> : source.role}
          </span>
          <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <RoleOrigin source={source} />
          </span>
        </li>
      ))}
      {member.roles.length === 0 && (
        <li className="text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>Member</Trans>
        </li>
      )}
    </ul>
    {isAdmin(member) && <MemberAdminSignIn member={member} />}
  </DetailField>
)
