/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { BookOpen, Bot, Boxes, Cpu, KeyRound, Palette, Plug, ScrollText, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { SectionSidebar, type SectionNavGroup } from '@/layout/sidebar/section-sidebar'
import type { SidebarSection } from '@/layout/sidebar/types'
import { useAppName } from '@/lib/branding-selectors'
import { useMembersAttentionCount } from './screens/members/use-members-attention-count'
import { adminPaths } from './admin-paths'

/** The admin sidebar for a deployment named `appName`. Each entry matches a route in `admin-routes.tsx`. */
export const adminNavGroups = (appName: string): SectionNavGroup[] => [
  {
    id: 'organization',
    label: msg`Organization`,
    items: [
      // The badge counts what waits on Members for an admin: identities to link and invitations held for review.
      { path: adminPaths.members, label: msg`Members`, icon: Users, useBadge: useMembersAttentionCount },
      { path: adminPaths.groups, label: msg`Groups`, icon: Boxes },
      { path: adminPaths.branding, label: msg`Branding`, icon: Palette },
    ],
  },
  {
    id: 'agents',
    label: msg`Agents`,
    items: [{ path: adminPaths.agents, label: msg`Agents`, icon: Bot }],
  },
  {
    id: 'thunderbolt-agent',
    label: msg`${appName} agent`,
    items: [
      { path: adminPaths.skills, label: msg`Skills`, icon: BookOpen },
      { path: adminPaths.connections, label: msg`Connections`, icon: Plug },
      { path: adminPaths.models, label: msg`Models`, icon: Cpu },
    ],
  },
  {
    id: 'security',
    label: msg`Security`,
    items: [
      { path: adminPaths.signInMethods, label: msg`Sign In`, icon: KeyRound },
      { path: adminPaths.auditLog, label: msg`Audit Log`, icon: ScrollText },
    ],
  },
]

type AdminSidebarProps = {
  isCollapsed: boolean
  onSectionChange: (section: SidebarSection) => void
  onNavigate: (path: string) => void
  onSearchClick?: () => void
  footer?: ReactNode
}

export const AdminSidebar = (props: AdminSidebarProps) => {
  const appName = useAppName()
  return <SectionSidebar {...props} activeSection="admin" groups={adminNavGroups(appName)} />
}
