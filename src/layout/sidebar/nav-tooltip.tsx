/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { TooltipContent } from '@/components/ui/tooltip'
import type { ComponentProps } from 'react'

/**
 * Tooltip content for a collapsed-rail item: its label, plus its keyboard shortcut when it has
 * one, so the icon-only rail still teaches the shortcut.
 */
export const navTooltip = (label: string, shortcut?: string): ComponentProps<typeof TooltipContent> => ({
  children: (
    <span className="flex items-center gap-2">
      {label}
      {shortcut && (
        <kbd aria-hidden="true" className="font-sans opacity-60">
          {shortcut}
        </kbd>
      )}
    </span>
  ),
})
