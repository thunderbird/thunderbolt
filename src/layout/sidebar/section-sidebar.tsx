/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { SidebarFooter } from '@/components/sidebar-footer'
import { SearchInput } from '@/components/ui/search-input'
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { useFormatters } from '@/i18n/use-formatters'
import { useAppName } from '@/lib/branding-selectors'
import { cn } from '@/lib/utils'
import type { I18n, MessageDescriptor } from '@lingui/core'
import { Trans, useLingui } from '@lingui/react/macro'
import { ArrowLeft, type LucideIcon } from 'lucide-react'
import { Fragment, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router'
import { RailDivider } from './rail-divider'
import { SidebarHeader } from './sidebar-header'

export type SectionNavItem = {
  path: string
  label: MessageDescriptor
  icon: LucideIcon
  /** Match sub-routes too (e.g. /settings/models/:id). Default: exact match. */
  matchPrefix?: boolean
  /** Where a click goes, when that differs from `path` (e.g. a hash on the page). */
  navigateTo?: string
  /** Rendered after the label, inside the button. */
  trailing?: ReactNode
  /** A count for the item, read by a hook: null or 0 hides it, and above 99 shows `99+`. */
  useBadge?: () => number | null
}

/** `id` carries the React key, since the label is a descriptor rather than a string. */
export type SectionNavGroup = { id: string; label: MessageDescriptor; items: SectionNavItem[] }

/** Its own component so each item's badge hook runs at a stable call site, never inside the map. */
const NavItemBadge = ({ useBadge }: { useBadge: () => number | null }) => {
  const count = useBadge()
  const formatters = useFormatters()
  if (!count) {
    return null
  }
  return <SidebarMenuBadge>{count > 99 ? `${formatters.number(99)}+` : formatters.number(count)}</SidebarMenuBadge>
}

/** The groups whose items' labels contain the query, case-insensitively; empty groups drop out. */
export const filterNavGroups = (groups: SectionNavGroup[], query: string, i18n: I18n): SectionNavGroup[] => {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) {
    return groups
  }
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => i18n._(item.label).toLocaleLowerCase().includes(needle)),
    }))
    .filter((group) => group.items.length > 0)
}

/**
 * The sidebar of a full-page console (the admin console): a way back to the app, a search box
 * over its sections, then the sections by group. It replaces the app sidebar rather than nesting
 * inside it, so the console never shares names with the app's own navigation.
 */
export const SectionSidebar = ({
  isCollapsed,
  onNavigate,
  groups,
  searchPlaceholder,
  footer = <SidebarFooter />,
}: {
  isCollapsed: boolean
  onNavigate: (path: string) => void
  groups: SectionNavGroup[]
  searchPlaceholder: string
  footer?: ReactNode
}) => {
  const { i18n, t } = useLingui()
  const { isMobile, toggleSidebar } = useSidebar()
  const appName = useAppName()
  const location = useLocation()
  const [query, setQuery] = useState('')
  const visibleGroups = isCollapsed ? groups : filterNavGroups(groups, query, i18n)
  const isItemActive = ({ path, matchPrefix }: SectionNavItem) =>
    matchPrefix ? location.pathname.startsWith(path) : location.pathname === path

  return (
    <SidebarContent className="flex flex-col h-full">
      <SidebarHeader onToggle={toggleSidebar} />

      <SidebarGroup
        className={cn(isCollapsed ? 'pt-2 pb-0' : 'pb-0', isMobile && 'pt-[calc(var(--header-safe-area-top)+0.5rem)]')}
      >
        <SidebarGroupContent className="flex flex-col gap-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={() => onNavigate('/chats/new')}
                tooltip={t`Back to ${appName}`}
                className="cursor-pointer text-muted-foreground"
              >
                <ArrowLeft className="size-4" />
                <span>
                  <Trans>Back to {appName}</Trans>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
          {!isCollapsed && (
            <SearchInput
              showIcon
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="h-[var(--touch-height-sm)] text-[length:var(--font-size-sm)]"
            />
          )}
        </SidebarGroupContent>
      </SidebarGroup>

      {visibleGroups.map((group, index) => (
        <Fragment key={group.id}>
          {/* Collapsed rail: the group labels are hidden, so a hairline
              divider takes over as the section boundary. */}
          {isCollapsed && <RailDivider />}
          {/* Collapsed: SidebarContent's gap-2 alone spaces the groups and
              their dividers, so the groups' own vertical padding would double
              it. The last group keeps its bottom padding against the footer. */}
          <SidebarGroup
            className={cn(isCollapsed ? (index === visibleGroups.length - 1 ? 'pt-0' : 'py-0') : undefined)}
          >
            <SidebarGroupLabel>{i18n._(group.label)}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => (
                  <SidebarMenuItem key={item.path}>
                    <SidebarMenuButton
                      onClick={() => onNavigate(item.navigateTo ?? item.path)}
                      tooltip={i18n._(item.label)}
                      className="cursor-pointer"
                      isActive={isItemActive(item)}
                    >
                      <item.icon className="size-4" />
                      <span>{i18n._(item.label)}</span>
                      {item.trailing}
                    </SidebarMenuButton>
                    {item.useBadge && <NavItemBadge useBadge={item.useBadge} />}
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </Fragment>
      ))}

      {!isCollapsed && query && visibleGroups.length === 0 && (
        <p className="px-4 text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>Nothing matches “{query}”.</Trans>
        </p>
      )}

      <div className="flex-1" />

      {footer}
    </SidebarContent>
  )
}
