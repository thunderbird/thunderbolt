/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button, mutedIconButtonClass } from '@/components/ui/button'

export type MembershipListItem = {
  id: string
  label: string
  /** A second line, as a person's email under their name. */
  detail?: string
  /** Shown at the end of the row, as the connection a synced group comes from. */
  badge?: ReactNode
  /** False keeps the row without a remove button even when the list has one. */
  isRemovable?: boolean
}

type MembershipListProps = {
  items: MembershipListItem[]
  /** Each removable row gets a remove button when given. */
  onRemove?: (id: string) => void
  removeLabel?: (item: MembershipListItem) => string
  /** Turns the remove buttons off, as while a save is in flight. */
  disabled?: boolean
}

/** The people in a group, or the groups a person is in, each with an optional remove button. */
export const MembershipList = ({ items, onRemove, removeLabel, disabled }: MembershipListProps) => {
  if (items.length === 0) {
    return null
  }
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item) => (
        <li key={item.id} className="flex min-h-9 items-center justify-between gap-2 rounded-md px-2 py-1.5">
          <span className="min-w-0">
            <span className="block truncate text-[length:var(--font-size-body)]">{item.label}</span>
            {item.detail && (
              <span className="block truncate text-[length:var(--font-size-xs)] text-muted-foreground">
                {item.detail}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {item.badge}
            {onRemove && item.isRemovable !== false && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={removeLabel?.(item)}
                className={mutedIconButtonClass}
                disabled={disabled}
                onClick={() => onRemove(item.id)}
              >
                <X />
              </Button>
            )}
          </span>
        </li>
      ))}
    </ul>
  )
}
