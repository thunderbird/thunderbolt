/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mobileHeaderControlFillDescendantClass } from '@/components/ui/modal-styles'
import { SidebarCloseButton } from '@/components/ui/sidebar-close-button'
import { ResponsiveModalActions, useResponsiveModalContext } from '@/components/ui/responsive-modal'
import { useMacWindowControlsClearance } from '@/hooks/use-window-controls-safe-area'
import { isFramelessControlsPlatform, isTauriDesktop } from '@/lib/platform'
import { withoutBidiControls } from '@/lib/safe-file-name'
import { cn } from '@/lib/utils'
import { type ReactNode } from 'react'

type ContentViewHeaderProps = {
  title: string
  /** Replaces the title heading, e.g. with the preview's address field. */
  titleSlot?: ReactNode
  onClose: () => void
  actions?: ReactNode
  className?: string
}

/**
 * Reusable header component for content views
 * Provides consistent layout with title, optional actions, and close button
 */
export const ContentViewHeader = ({ title, titleSlot, onClose, actions, className = '' }: ContentViewHeaderProps) => {
  const { isMobile } = useResponsiveModalContext()
  // At mobile width the content view fills the whole window, putting this
  // header's top-left under the macOS traffic lights — start the title to
  // their right (pl-24: the lights end at ~x=68, plus breathing room).
  const needsWindowControlsClearance = useMacWindowControlsClearance()
  // In the desktop app this header can be the topmost strip of the window
  // (full-window panel at mobile width), so it doubles as the drag surface —
  // same as every other header strip. Children (title, buttons) still receive
  // clicks; only the empty area initiates a drag.
  const dragProps = isTauriDesktop() ? { 'data-tauri-drag-region': true } : {}
  // When this panel is open it occupies the window's top-right corner — where
  // the frameless Windows/Linux caption buttons live — so reserve their width
  // (plus the header's own right inset) to keep the close button clear of them.
  const framelessControlsClearance = isFramelessControlsPlatform()
    ? { paddingRight: 'calc(var(--window-controls-width) + 0.5rem)' }
    : undefined

  return (
    <div
      {...dragProps}
      style={framelessControlsClearance}
      className={cn(
        'flex w-full flex-shrink-0 items-center',
        // Desktop headers sit atop a scrolling panel and always draw the
        // divider; callers only supply their surface color.
        isMobile
          ? 'min-h-[calc(var(--modal-top-inset)+3rem)] justify-center px-16 pb-3 pt-[calc(var(--modal-top-inset)+1rem)]'
          : 'h-12 justify-between border-b border-border pl-4 pr-2',
        needsWindowControlsClearance && !isMobile && 'pl-24',
        className,
      )}
    >
      {titleSlot ? (
        <div className="mr-2 min-w-0 flex-1">{titleSlot}</div>
      ) : (
        <h2 className="truncate text-lg font-semibold">{withoutBidiControls(title)}</h2>
      )}
      {isMobile && actions && (
        <ResponsiveModalActions className={cn('gap-1', mobileHeaderControlFillDescendantClass)}>
          {actions}
        </ResponsiveModalActions>
      )}
      {!isMobile && (
        <div className="flex items-center gap-2">
          {actions}
          <SidebarCloseButton onClick={onClose} />
        </div>
      )}
    </div>
  )
}
