/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { BookOpen, Bot, Boxes, ChartColumn, Cpu, KeyRound, Plug, ScrollText, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { SectionSidebar, type SectionNavGroup } from '@/layout/sidebar/section-sidebar'
import type { SidebarSection } from '@/layout/sidebar/types'
import { useAppName } from '@/lib/branding-selectors'
import { useMembersAttentionCount } from './screens/members/use-members-attention-count'

/** The admin sidebar for a deployment named `appName`. Each entry matches a route in `admin-routes.tsx`. */
export const adminNavGroups = (appName: string): SectionNavGroup[] => [
  {
    id: 'people',
    label: msg`People`,
    items: [
      // The badge counts the identities waiting on Members for an admin to link them.
      { path: '/admin/members', label: msg`Members`, icon: Users, useBadge: useMembersAttentionCount },
      { path: '/admin/groups', label: msg`Groups`, icon: Boxes },
    ],
  },
  {
    id: 'agents',
    label: msg`Agents`,
    items: [{ path: '/admin/agents', label: msg`Agents`, icon: Bot }],
  },
  {
    id: 'thunderbolt-agent',
    label: msg`${appName} agent`,
    items: [
      { path: '/admin/thunderbolt/skills', label: msg`Skills`, icon: BookOpen },
      { path: '/admin/thunderbolt/connections', label: msg`Connections`, icon: Plug },
      { path: '/admin/thunderbolt/models', label: msg`Models`, icon: Cpu },
    ],
  },
  {
    id: 'security',
    label: msg`Security`,
    items: [
      { path: '/admin/sign-in-methods', label: msg`Sign In`, icon: KeyRound },
      { path: '/admin/audit-log', label: msg`Audit Log`, icon: ScrollText },
      { path: '/admin/usage', label: msg`Usage`, icon: ChartColumn },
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
