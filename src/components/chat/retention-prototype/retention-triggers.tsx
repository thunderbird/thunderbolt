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
 * Header control for the popover surface. Keep is the default, so it stays a
 * quiet icon; anything else earns a labelled pill so the state is visible
 * without opening anything.
 */
export const RetentionPill = ({ retention, className, ...props }: TriggerProps) => {
  const labels = useRetentionLabels()
  const copy = kindCopy[kindOf(retention)]
  const pill = labels.pill(retention)
  const name = labels.controlName(retention)

  if (pill === undefined) {
    return (
      <Button variant="ghost" size="icon" aria-label={name} className={cn(mutedIconButtonClass, className)} {...props}>
        <copy.icon />
      </Button>
    )
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={name}
      className={cn(
        'h-[var(--touch-height-sm)] gap-1.5 rounded-xl px-2.5 text-[length:var(--font-size-sm)] font-normal text-muted-foreground hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground',
        className,
      )}
      {...props}
    >
      <copy.icon aria-hidden="true" className="size-[var(--icon-size-sm)]" />
      {pill}
    </Button>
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
