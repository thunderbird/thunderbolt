/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ComponentProps, ReactNode } from 'react'

import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { EditDeleteContextMenuContent } from './edit-delete-context-menu'
import { Card } from '@/components/ui/card'
import { pageCreateActionClearanceClass } from '@/components/ui/page-create-action'
import { cn } from '@/lib/utils'

/** Shared width and padding; mobile pages reserve the floating header at rest. */
export const SettingsPageShell = ({ className, ...props }: ComponentProps<'section'>) => (
  <section
    className={cn(
      'mx-auto flex w-full max-w-[760px] flex-col bg-background p-4 text-foreground max-md:pt-[calc(var(--header-inset)+1rem)] md:px-5 md:pt-1',
      pageCreateActionClearanceClass,
      className,
    )}
    {...props}
  />
)

/** The scrollable list column of a settings page: centered, width-capped shell. */
export const SettingsListPane = ({ className, ...props }: ComponentProps<'section'>) => (
  <SettingsPageShell className={cn('h-full gap-3 max-md:pb-0 md:min-w-[360px]', className)} {...props} />
)

/**
 * `SettingsListBody` variant for row lists (models, agents): wider row gap and
 * an extra 0.75rem of mobile runway below the floating header.
 */
export const settingsListBodyRowsClass = 'gap-4 max-md:pt-[calc(var(--header-inset)+0.75rem)] md:pt-0'

/**
 * The scrolling region inside `SettingsListPane`. On mobile it extends beneath
 * the floating header while equivalent padding keeps its resting position.
 */
export const SettingsListBody = ({ className, ...props }: ComponentProps<'div'>) => (
  <div
    className={cn(
      'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto max-md:-mt-[var(--header-inset)] max-md:pt-[var(--header-inset)]',
      pageCreateActionClearanceClass,
      className,
    )}
    {...props}
  />
)

/** Uppercase section heading between groups of settings rows. */
export const SettingsSectionLabel = ({ className, ...props }: ComponentProps<'h2'>) => (
  <h2
    className={cn(
      'text-[length:var(--font-size-xs)] font-medium uppercase tracking-wide text-muted-foreground',
      className,
    )}
    {...props}
  />
)

type SettingsSelectableRowProps = Omit<ComponentProps<typeof Card>, 'onSelect' | 'title' | 'contextMenu'> & {
  /** The standard right-click Edit/Remove menu. */
  contextMenu?: { onEdit?: () => void; onRemove?: () => void }
  /** A right-click menu of the row's own items (`ContextMenuItem`s), for rows whose actions aren't Edit/Remove. */
  contextMenuItems?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  leading?: ReactNode
  /** Interactive controls (e.g. a switch) in their own lane outside the row's tap target. */
  trailing?: ReactNode
  /** Decorative affordance (e.g. a chevron) rendered inside the tap target so clicking it selects the row. */
  trailingIcon?: ReactNode
  isSelected?: boolean
  isDimmed?: boolean
  onSelect: () => void
}

/** Shared settings row with a full-height trailing-control lane. */
export const SettingsSelectableRow = ({
  contextMenu,
  contextMenuItems,
  title,
  subtitle,
  leading,
  trailing,
  trailingIcon,
  isSelected = false,
  isDimmed = false,
  onSelect,
  className,
  ...props
}: SettingsSelectableRowProps) => {
  const row = (
    <Card
      className={cn(
        // The row button's focus ring is drawn on the card so it wraps the trailing lane too, and inset so the
        // list's scroll body cannot clip it.
        'flex-row items-stretch gap-0 border-border p-0 transition-colors has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-inset has-[>button:focus-visible]:ring-ring',
        isSelected ? 'bg-accent' : 'hover:bg-secondary/50',
        className,
      )}
      {...props}
    >
      <button
        type="button"
        aria-pressed={isSelected}
        onClick={onSelect}
        className={cn(
          'flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-l-[inherit] px-4 py-3 text-left outline-none',
          !trailing && 'rounded-r-[inherit] pr-4',
        )}
      >
        {leading && <span className="flex shrink-0 items-center justify-center">{leading}</span>}
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              'block text-base font-medium max-md:break-words md:truncate',
              isDimmed && 'text-muted-foreground',
            )}
          >
            {title}
          </span>
          {subtitle && (
            <span className="block text-[length:var(--font-size-sm)] text-muted-foreground max-md:break-words md:truncate">
              {subtitle}
            </span>
          )}
        </span>
        {trailingIcon && <span className="flex shrink-0 items-center">{trailingIcon}</span>}
      </button>
      {trailing && <div className="flex shrink-0 items-center rounded-r-[inherit] pr-4">{trailing}</div>}
    </Card>
  )
  if (!contextMenu && !contextMenuItems) {
    return row
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div>{row}</div>
      </ContextMenuTrigger>
      {contextMenuItems ? (
        <ContextMenuContent className="min-w-56">{contextMenuItems}</ContextMenuContent>
      ) : (
        <EditDeleteContextMenuContent onEdit={contextMenu?.onEdit} onDelete={contextMenu?.onRemove} />
      )}
    </ContextMenu>
  )
}
