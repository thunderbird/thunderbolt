/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MessageCircle, MessageCircleDashed } from 'lucide-react'
import type { ComponentProps } from 'react'

import { Button, mutedIconButtonClass } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

import { kindCopy } from './retention-copy'
import { kindOf, type Retention } from './retention-model'
import { useRetentionLabels } from './use-retention-labels'

type TriggerProps = { retention: Retention } & Omit<ComponentProps<'button'>, 'children'>

/**
 * Header control for the popover surface: icon only, so it never competes
 * with the conversation. The icon names the state (cloud = kept, timer =
 * auto-delete, dashed bubble = incognito) and hovering shows the detail.
 * Touch devices have no hover; there the popover itself carries the detail.
 */
export const RetentionPill = ({ retention, className, ...props }: TriggerProps) => {
  const labels = useRetentionLabels()
  const copy = kindCopy[kindOf(retention)]
  // Popover/drawer triggers pass their props (ref, onClick, aria-*) through here onto the button.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={labels.controlName(retention)}
          className={cn(mutedIconButtonClass, retention !== 'keep' && 'text-foreground', className)}
          {...props}
        >
          <copy.icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{labels.tooltip(retention)}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The PRD's "temporary chat bubble": a solid bubble while the chat is kept, a
 * dashed one once it is temporary in any way. The tooltip carries the detail
 * an icon alone cannot.
 */
export const RetentionBubble = ({ retention, className, ...props }: TriggerProps) => {
  const labels = useRetentionLabels()
  const name = labels.controlName(retention)
  const Icon = retention === 'keep' ? MessageCircle : MessageCircleDashed
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={name}
          className={cn(mutedIconButtonClass, retention !== 'keep' && 'text-foreground', className)}
          {...props}
        >
          <Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{name}</TooltipContent>
    </Tooltip>
  )
}
