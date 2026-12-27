/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { mutedIconButtonClass } from '@/components/ui/button'
import { useMobileForegroundPortalTarget } from '@/components/ui/mobile-foreground-portal'
import { mobileHeaderControlFillClass } from '@/components/ui/modal-styles'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

/** On phones, a header icon button as a top-right circle, one control left of the search button. */
export const mobileSecondHeaderControl = {
  className: cn(
    mutedIconButtonClass,
    mobileHeaderControlFillClass,
    'fixed right-[calc(1rem+var(--touch-height-lg))] z-30',
  ),
  style: { top: 'var(--header-control-top)' },
}

/**
 * A header control where each viewport expects it: in the header row on desktop, and on phones, where
 * the floating header has no room, portaled to the foreground shell so it moves with it.
 */
export const HeaderControlPortal = ({ children }: { children: ReactNode }) => {
  const { isMobile } = useIsMobile()
  const portalTarget = useMobileForegroundPortalTarget()
  if (!isMobile) {
    return children
  }
  return portalTarget ? createPortal(children, portalTarget) : null
}
