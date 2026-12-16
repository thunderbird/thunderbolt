/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { FlaskConical } from 'lucide-react'

import { prototypesAvailable } from '@/components/chat/retention-prototype/in-app/retention-prototype-flags'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

import { RetentionPrototypeControls } from './retention-prototype-controls'

/**
 * Dev builds and PR previews only: a flask in the sidebar footer that opens the design
 * prototype switches in place, so comparing variants never leaves the chat.
 * The same controls stay in Dev Settings.
 */
export const PrototypeSwitcher = ({ className }: { className?: string }) => {
  if (!prototypesAvailable()) {
    return null
  }
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Design prototypes"
              className={cn(
                'flex size-[var(--touch-height-default)] shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground',
                className,
              )}
            >
              <FlaskConical className="size-[var(--icon-size-default)]" />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">Design prototypes</TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="start" sideOffset={6} collisionPadding={8} className="w-80 p-4">
        <div className="flex flex-col gap-4">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Design prototypes</p>
          <RetentionPrototypeControls />
        </div>
      </PopoverContent>
    </Popover>
  )
}
