/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSidebar } from '@/components/ui/sidebar'
import { useIsMobile } from '@/hooks/use-mobile'
import { isFramelessControlsPlatform, isMacDesktop, isTauriDesktop } from '@/lib/platform'
import { cn } from '@/lib/utils'
import type { ReactNode } from 'react'

type TopBannerProps = {
  /** Accessible name of the banner's region. */
  label: string
  icon: ReactNode
  title: ReactNode
  description: ReactNode
  actions: ReactNode
  /** One row on mobile: the description is visually hidden and left to the dialog the action opens. */
  compact?: boolean
  /** Sits below another banner, which already clears the safe area, the traffic lights and the window controls. */
  stacked?: boolean
}

/**
 * A strip across the top of the content column with an icon, a title, a description and actions. It is not modal
 * and takes no focus; the text is a polite status. `TopBannerColumn` (`src/layout/`) places it.
 */
export const TopBanner = ({ label, icon, title, description, actions, compact, stacked }: TopBannerProps) => {
  const { isMobile } = useIsMobile()
  const { state: sidebarState } = useSidebar()
  // Same rules as the floating header: the macOS traffic lights overhang a
  // collapsed sidebar, and both desktop apps drag the window by their top row.
  const needsTrafficLightClearance = !stacked && isMacDesktop() && !isMobile && sidebarState === 'collapsed'
  const dragProps = isTauriDesktop() ? { 'data-tauri-drag-region': true } : {}

  return (
    <section
      {...dragProps}
      aria-label={label}
      className={cn(
        'relative z-40 flex shrink-0 gap-2 border-b border-border bg-card px-4 pb-2 md:flex-row md:items-center md:gap-4',
        compact ? 'flex-row items-center' : 'flex-col',
      )}
      style={{
        paddingTop: stacked ? '0.5rem' : 'calc(var(--header-safe-area-top) + 0.5rem)',
        // The banner spans the window's top-right corner, where the frameless Windows/Linux
        // caption buttons are pinned (see WindowControls); keep the actions clear of them.
        paddingRight:
          !stacked && isFramelessControlsPlatform() ? 'calc(var(--window-controls-width) + 0.5rem)' : undefined,
      }}
    >
      <div
        className={cn(
          'flex min-w-0 flex-1 gap-3 md:items-center',
          compact ? 'items-center' : 'items-start',
          needsTrafficLightClearance && 'ml-8',
        )}
      >
        <span className={cn('shrink-0 md:mt-0', !compact && 'mt-0.5')}>{icon}</span>
        <p className="min-w-0 text-[length:var(--font-size-sm)] text-muted-foreground" role="status">
          <span className="font-medium text-foreground">{title}</span>{' '}
          <span className={cn(compact && 'max-md:sr-only')}>{description}</span>
        </p>
      </div>
      <div className={cn('flex shrink-0 items-center gap-2', !compact && 'pl-7 md:pl-0')}>{actions}</div>
    </section>
  )
}
