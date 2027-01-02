/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Pencil } from 'lucide-react'
import { type ComponentProps, type ReactNode, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ResponsivePopover } from '@/components/ui/responsive-popover'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageLimitTarget } from '@shared/admin-api'
import { usageLimitMaxCents } from '@shared/usage-limits'
import { InlineError } from '../../components/inline-error'
import { useUsageLimitControl } from './use-usage-limit-control'

type UsageLimitControlProps = {
  target: UsageLimitTarget
  /** Who the limit is for, as the popover and the trigger's accessible name say it. */
  name: string
  /** The target's own saved limit in cents, or null when it has none. */
  ownCents: number | null
  /** A member's highest group limit: what they get while they have no limit of their own. */
  groupLimit?: { name: string; cents: number } | null
  /**
   * Which side the amount and its source line hug. `end` (the default) suits a control at the end of a row, so the
   * amounts line up down a list; `start` suits one placed under text.
   */
  align?: 'start' | 'end'
}

/** A limit choice: a full-height row that fills while it is the picked one. */
export const LimitChoice = ({ children, ...input }: ComponentProps<'input'> & { children: ReactNode }) => (
  <label className="flex min-h-[var(--touch-height-default)] cursor-pointer items-center gap-3 rounded-md px-2 text-[length:var(--font-size-body)] has-[:checked]:bg-accent">
    <input type="radio" className="size-4 shrink-0 accent-primary" {...input} />
    {children}
  </label>
)

/** Keep the locale's currency sign outside the editable digits. */
export const AmountInput = ({ monthly, ...props }: ComponentProps<typeof Input> & { monthly?: boolean }) => {
  const { usdSymbol } = useFormatters()
  const sign = (
    <span aria-hidden="true" className="shrink-0 text-[length:var(--font-size-body)] text-muted-foreground">
      {usdSymbol.symbol}
    </span>
  )
  return (
    <div className="flex items-center gap-2">
      {usdSymbol.before && sign}
      <Input inputMode="decimal" autoComplete="off" className="w-32" {...props} />
      {!usdSymbol.before && sign}
      {monthly && (
        <span className="shrink-0 text-[length:var(--font-size-body)]">
          <Trans>per month</Trans>
        </span>
      )}
    </div>
  )
}

export const MonthlyAmountInput = (props: ComponentProps<typeof Input>) => <AmountInput monthly {...props} />

/**
 * The monthly limit of a member or a group: the trigger shows the amount that applies today over where it comes
 * from ("per month" for an own limit, "From Engineering" for a group's), and the popover edits it. A member can
 * inherit their groups' limit or set their own; a group has a limit or none.
 */
export const UsageLimitControl = ({
  target,
  name,
  ownCents,
  groupLimit = null,
  align = 'end',
}: UsageLimitControlProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const state = useUsageLimitControl({ target, ownCents })
  const radioName = useId()
  const amountId = useId()
  const hintId = useId()
  const [portalContainer, setPortalContainer] = useState<HTMLElement>()
  const money = formatters.centsUsd
  const inherited = ownCents === null ? groupLimit : null
  const title = t`Usage limit for ${name}`

  const trigger = () => {
    if (ownCents !== null) {
      const amount = money(ownCents)
      return { amount, source: t`per month`, label: t`${amount} per month` }
    }
    if (groupLimit) {
      const groupName = groupLimit.name
      const amount = money(groupLimit.cents)
      return { amount, source: t`From ${groupName}`, label: t`${amount} from ${groupName}` }
    }
    const none = t`No limit`
    return { amount: none, source: null, label: none }
  }
  const inheritLabel = () => {
    if (target.kind === 'member' && groupLimit) {
      const amount = money(groupLimit.cents)
      return t`Use group limit (${amount})`
    }
    return t`No limit`
  }
  const current = trigger()
  const replacedGroup = target.kind === 'member' ? groupLimit?.name : undefined
  const minimum = money(1)
  const maximum = money(usageLimitMaxCents)

  return (
    <ResponsivePopover
      open={state.open}
      onOpenChange={state.setOpen}
      title={title}
      desktopMenu={{ align: 'end', className: 'w-72 max-w-[calc(100vw-2rem)]' }}
      mobileMenu={{ portalContainer }}
      trigger={
        <Button
          variant="ghost"
          className={cn(
            'h-auto min-h-[var(--touch-height-default)] max-w-56 gap-2 border border-transparent px-2 py-1.5 has-[>svg]:px-2 font-normal hover:border-border aria-expanded:border-border aria-expanded:bg-accent',
            align === 'end' ? 'text-right' : 'text-left',
          )}
          aria-label={t`Usage limit for ${name}: ${current.label}`}
          // At phone width a member or group panel is a Radix dialog: keep the sheet inside it, or the dialog's
          // focus trap pulls focus out of the amount field.
          onClick={(event) =>
            setPortalContainer(event.currentTarget.closest<HTMLElement>('[role="dialog"]') ?? undefined)
          }
        >
          <span className="flex min-w-0 flex-col">
            <span className="tabular-nums">{current.amount}</span>
            {current.source && (
              <span className="truncate text-[length:var(--font-size-sm)] text-muted-foreground">{current.source}</span>
            )}
          </span>
          <Pencil aria-hidden="true" className="ml-auto size-[var(--icon-size-sm)] text-muted-foreground" />
        </Button>
      }
    >
      <form
        className="flex min-h-0 flex-col gap-3 p-1 max-md:px-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!state.isInvalid) {
            state.save.mutate()
          }
        }}
      >
        {/* Only the body scrolls, so on a short phone with the keyboard open Cancel and Save stay in view.
            The negative margin and matching padding keep focus rings inside the scroll area. */}
        <div className="-m-1 flex min-h-0 flex-col gap-3 overflow-y-auto p-1">
          {/* The phone sheet shows the title itself. */}
          <h3 className="text-[length:var(--font-size-body)] font-semibold max-md:hidden">{title}</h3>
          <fieldset className="flex flex-col gap-1" disabled={state.save.isPending}>
            <legend className="sr-only">
              <Trans>Monthly usage limit</Trans>
            </legend>
            <LimitChoice name={radioName} checked={state.mode === 'inherit'} onChange={() => state.setMode('inherit')}>
              {inheritLabel()}
            </LimitChoice>
            <LimitChoice name={radioName} checked={state.mode === 'custom'} onChange={() => state.setMode('custom')}>
              <Trans>Custom amount</Trans>
            </LimitChoice>
          </fieldset>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={amountId} className="text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>Monthly limit in dollars</Trans>
            </label>
            <MonthlyAmountInput
              id={amountId}
              aria-invalid={state.showsAmountError}
              aria-describedby={replacedGroup ? hintId : undefined}
              disabled={state.mode !== 'custom' || state.save.isPending}
              // While the member inherits, the field shows what they get today.
              placeholder={inherited ? formatters.centsAmount(inherited.cents) : undefined}
              value={state.text}
              onChange={(event) => state.setText(event.target.value)}
            />
            {state.showsAmountError && (
              <p role="alert" className="text-[length:var(--font-size-sm)] text-destructive">
                <Trans>
                  Enter an amount from {minimum} to {maximum}, with at most two decimals.
                </Trans>
              </p>
            )}
            {replacedGroup && (
              <p id={hintId} className="text-[length:var(--font-size-sm)] text-muted-foreground">
                <Trans>A custom amount replaces the {replacedGroup} limit.</Trans>
              </p>
            )}
          </div>
          <InlineError error={state.save.error} />
        </div>
        <div className="flex shrink-0 justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => state.setOpen(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button type="submit" size="sm" disabled={state.isInvalid} isLoading={state.save.isPending}>
            <Trans>Save</Trans>
          </Button>
        </div>
      </form>
    </ResponsivePopover>
  )
}
