/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ComponentProps, ReactNode } from 'react'

import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { EditDeleteContextMenuContent } from './edit-delete-context-menu'
import { Card } from '@/components/ui/card'
import { pageCreateActionClearanceClass } from '@/components/ui/page-create-action'
import { cn } from '@/lib/utils'

/**
 * Shared width and padding; mobile pages reserve the floating header at rest. Every page keeps its content
 * 24px below the title; a page of several sections stacks them in `SettingsSections`.
 */
export const SettingsPageShell = ({ className, ...props }: ComponentProps<'section'>) => (
  <section
    className={cn(
      // A size container, so rows lay out by the page's width rather than the window's (see `SettingRow`).
      '@container mx-auto flex w-full max-w-[760px] flex-col gap-6 bg-background p-4 text-foreground max-md:pt-[calc(var(--header-inset)+1rem)] md:px-5 md:pt-1',
      // In the Settings modal: even 32px side margins, with the title row starting below the close button.
      'md:in-settings:px-8 md:in-settings:pt-12 md:in-settings:pb-12',
      pageCreateActionClearanceClass,
      className,
    )}
    {...props}
  />
)

/** The scrollable list column of a settings page: centered, width-capped shell. */
export const SettingsListPane = ({ className, ...props }: ComponentProps<'section'>) => (
  <SettingsPageShell className={cn('h-full max-md:pb-0 md:min-w-[360px]', className)} {...props} />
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

/** A page's sections, 40px apart; the page title above them stays at the shell's 24px. */
export const SettingsSections = ({ className, ...props }: ComponentProps<'div'>) => (
  <div className={cn('flex flex-col gap-10', className)} {...props} />
)

type SettingsSectionProps = Omit<ComponentProps<'section'>, 'title'> & {
  title: ReactNode
  /** A control beside the heading, such as an add button. */
  action?: ReactNode
}

/**
 * A titled block on a Settings page. Pages stack these in `SettingsSections`, and the heading sits 12px
 * above its content, so every page shares one vertical rhythm.
 */
export const SettingsSection = ({ title, action, children, className, ...props }: SettingsSectionProps) => (
  <section className={cn('flex flex-col gap-3', className)} {...props}>
    <div className="flex min-h-[var(--touch-height-sm)] items-center justify-between gap-4">
      <h2 className="text-base font-medium text-foreground">{title}</h2>
      {action}
    </div>
    {children}
  </section>
)

/**
 * One card of rows divided by full-width hairlines. Use with `data-slot="settings-group"` on another
 * element (a `<ul>`) when the rows need list semantics; `SettingsSelectableRow`s inside drop their own card.
 */
export const settingsGroupClass =
  'flex flex-col divide-y divide-border overflow-hidden rounded-xl border bg-card text-card-foreground'

/** One card of settings rows, divided by full-width hairlines. */
export const SettingsGroup = ({ className, ...props }: ComponentProps<'div'>) => (
  <div data-slot="settings-group" className={cn(settingsGroupClass, className)} {...props} />
)

/**
 * The box every settings row shares, plain or selectable: a 20px side inset and a min height that clears a
 * two-line row at every viewport, so one- and two-line rows come out the same height.
 */
export const settingsRowBoxClass = 'min-h-18 px-5 py-3'

/** A settings row's title. */
export const settingsRowTitleClass = 'text-base font-medium'

/** The line under a settings row's title. */
export const settingsRowDescriptionClass = 'text-sm text-muted-foreground'

type SettingRowProps = {
  /** The setting's name: plain text, or a `ModificationIndicator` rendered as its label. */
  label: ReactNode
  description?: ReactNode
  /** The control. */
  children: ReactNode
  /**
   * For controls too wide to sit beside a long label (inputs, segmented choices): on a page at least
   * 36rem wide they take a fixed lane on the right; on a narrower page (a phone, a narrow desktop
   * window) they drop below the label. Measured on the page, not the window, so the sidebar counts.
   */
  wide?: boolean
  className?: string
}

/** One setting inside a `SettingsGroup`: label and description on the left, its control on the right. */
export const SettingRow = ({ label, description, children, wide = false, className }: SettingRowProps) => (
  <div
    className={cn(
      'flex gap-x-6 gap-y-3',
      settingsRowBoxClass,
      wide ? 'flex-col @xl:flex-row @xl:items-center' : 'items-center',
      className,
    )}
  >
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className={settingsRowTitleClass}>{label}</div>
      {description && <p className={settingsRowDescriptionClass}>{description}</p>}
    </div>
    <div className={cn('flex shrink-0 items-center', wide && '@xl:w-72 @xl:justify-end')}>{children}</div>
  </div>
)

/** Uppercase section heading between groups of settings rows. */
export const SettingsSectionLabel = ({ className, ...props }: ComponentProps<'h2'>) => (
  <h2 className={cn('text-xs font-medium uppercase tracking-wide text-muted-foreground', className)} {...props} />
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
  ariaLabel: string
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
  ariaLabel,
  className,
  ...props
}: SettingsSelectableRowProps) => {
  const row = (
    <Card
      className={cn(
        'flex-row items-stretch gap-0 border-border p-0 transition-colors',
        'min-h-18',
        // Inside a SettingsGroup the group draws the card and the dividers; the row is just a row.
        'in-data-[slot=settings-group]:rounded-none in-data-[slot=settings-group]:border-0 in-data-[slot=settings-group]:bg-transparent',
        isSelected
          ? 'bg-accent in-data-[slot=settings-group]:bg-accent'
          : 'hover:bg-secondary/50 in-data-[slot=settings-group]:hover:bg-secondary/50',
        className,
      )}
      {...props}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        aria-pressed={isSelected}
        onClick={onSelect}
        className={cn(
          'flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-l-[inherit] px-5 py-3 text-left',
          !trailing && 'rounded-r-[inherit]',
        )}
      >
        {leading && <span className="flex shrink-0 items-center justify-center">{leading}</span>}
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate', settingsRowTitleClass, isDimmed && 'text-muted-foreground')}>
            {title}
          </span>
          {subtitle && <span className={cn('block truncate', settingsRowDescriptionClass)}>{subtitle}</span>}
        </span>
        {trailingIcon && <span className="flex shrink-0 items-center">{trailingIcon}</span>}
      </button>
      {trailing && <div className="flex shrink-0 items-center rounded-r-[inherit] pr-5">{trailing}</div>}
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
