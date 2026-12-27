/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Link } from 'react-router'
import type { AdminMember } from '@shared/admin-api'
import { adminItemLink } from '../../components/use-resource-page-state'
import { GroupSourceBadge } from '../groups/group-source-badge'

/** A member's groups, linked to each group, a synced one badged with the connection it comes from. */
export const MemberGroupList = ({ groups }: { groups: AdminMember['groups'] }) => (
  <ul className="flex flex-col gap-1.5">
    {groups.map((group) => (
      <li key={group.id} className="flex flex-wrap items-center gap-x-2">
        <Link {...adminItemLink('/admin/groups', group.id)} className="text-base leading-snug underline">
          {group.name}
        </Link>
        <GroupSourceBadge source={group.source} />
      </li>
    ))}
  </ul>
)
