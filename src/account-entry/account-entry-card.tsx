/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cn } from '@/lib/utils'
import type { ReactNode } from 'react'

type AccountEntryCardProps = {
  children: ReactNode
}

/**
 * Shared card container for account entry.
 * Responsive: full-screen on mobile, fixed-size card on desktop.
 * Uses CSS media queries to avoid layout flicker during navigation.
 */
export const AccountEntryCard = ({ children }: AccountEntryCardProps) => {
  return (
    <div
      className={cn(
        'relative flex flex-col items-center backdrop-blur-[5px]',
        // Mobile styles (default)
        'inset-0 w-full h-full border-0 rounded-none p-0 justify-start overflow-hidden',
        // Desktop styles (md breakpoint = 768px)
        'md:h-[650px] md:max-h-[calc(100dvh-2rem)] md:w-[512px] md:min-h-0 md:rounded-2xl md:border md:border-border md:p-0 md:justify-center',
      )}
    >
      {children}
    </div>
  )
}
