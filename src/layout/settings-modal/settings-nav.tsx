/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { RecoveryContinuityNavDot, useRecoveryContinuityAttention } from '@/components/recovery-continuity'
import { SearchInput } from '@/components/ui/search-input'
import { cn } from '@/lib/utils'
import { Trans, useLingui } from '@lingui/react/macro'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { useLocation } from 'react-router'
import {
  filterSettingsSections,
  isSectionActive,
  settingsHomePath,
  type SettingsSection,
  type SettingsSectionGroup,
} from './settings-sections'

type SettingsNavProps = {
  groups: SettingsSectionGroup[]
  /**
   * `sidebar` sits beside the open section and marks it active. `list` (a narrow desktop window) and
   * `phone` fill the modal as their own screen: full-width rows with a chevron, nothing marked active.
   * `phone` adds touch sizing and clears the floating header.
   */
  variant: 'sidebar' | 'list' | 'phone'
  /** The page the list was reached from; its section's row takes focus, so Back lands where you left. */
  focusPath?: string
  onSelect: (path: string) => void
}

/** The Settings modal's own navigation: a search box, then the sections by group. */
export const SettingsNav = ({ groups, variant, focusPath, onSelect }: SettingsNavProps) => {
  const { i18n, t } = useLingui()
  const { pathname } = useLocation()
  const [query, setQuery] = useState('')
  const recoveryNeedsAttention = useRecoveryContinuityAttention()
  const visibleGroups = filterSettingsSections(groups, query, i18n)
  const asList = variant !== 'sidebar'
  const isPhone = variant === 'phone'

  // Preferences carries the recovery-phrase reminder dot, and a click jumps to that card.
  const destination = (section: SettingsSection) =>
    section.path === settingsHomePath && recoveryNeedsAttention
      ? `${settingsHomePath}#recovery-phrase-status`
      : section.path

  return (
    <nav
      aria-label={t`Settings sections`}
      className={cn(
        'flex min-h-0 flex-col gap-3 overflow-y-auto p-3',
        variant === 'sidebar' && 'w-60 shrink-0 border-r border-border/70 bg-sidebar',
        variant === 'list' && 'w-full',
        isPhone && 'w-full pt-[var(--header-safe-area-top)]',
      )}
    >
      <h2 className={cn('px-2 pt-1 font-semibold', isPhone ? 'text-2xl' : 'text-lg')}>
        <Trans>Settings</Trans>
      </h2>
      <SearchInput
        showIcon
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t`Search settings`}
        aria-label={t`Search settings`}
        className="h-[var(--touch-height-default)] text-[length:var(--font-size-body)]"
      />
      {visibleGroups.length === 0 && (
        <p className="px-2 text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>No settings match “{query}”.</Trans>
        </p>
      )}
      {visibleGroups.map((group) => (
        <div key={group.id} className="flex flex-col gap-0.5">
          <h3 className="px-2 pb-1 text-[length:var(--font-size-sm)] font-medium text-muted-foreground">
            {i18n._(group.label)}
          </h3>
          {group.sections.map((section) => {
            const active = !asList && isSectionActive(section, pathname)
            return (
              <button
                key={section.path}
                type="button"
                aria-current={active ? 'page' : undefined}
                autoFocus={focusPath !== undefined && isSectionActive(section, focusPath)}
                onClick={() => onSelect(destination(section))}
                className={cn(
                  'flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 text-left transition-colors',
                  'hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring',
                  // Desktop matches the body's type scale (setting rows are 16px), so the nav doesn't read as fine print.
                  isPhone
                    ? 'h-[var(--touch-height-lg)] text-[length:var(--font-size-sm)]'
                    : 'h-9 text-[length:var(--font-size-body)]',
                  active && 'bg-sidebar-accent font-medium text-sidebar-accent-foreground',
                )}
              >
                <section.icon
                  className={cn('shrink-0', isPhone ? 'size-4' : 'size-4.5')}
                  strokeWidth={isPhone ? 2 : 1.75}
                />
                <span className="flex-1 truncate">{i18n._(section.label)}</span>
                {section.path === settingsHomePath && <RecoveryContinuityNavDot placement="trailing" />}
                {asList && <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
              </button>
            )
          })}
        </div>
      ))}
    </nav>
  )
}
