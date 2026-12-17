/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ResponsivePopover } from '@/components/ui/responsive-popover'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageLimitTarget } from '@shared/admin-api'
import { centsToNanoUsd, usageLimitMaxCents } from '@shared/usage-limits'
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
}

/**
 * The monthly limit of a member or a group: the trigger says what applies today ("$150.00 / month", "No limit",
 * "From Engineering: $200.00") and the popover edits it. A member can inherit their groups' limit or set their own;
 * a group has a limit or none.
 */
export const UsageLimitControl = ({ target, name, ownCents, groupLimit = null }: UsageLimitControlProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const state = useUsageLimitControl({ target, ownCents })
  const radioName = useId()
  const [portalContainer, setPortalContainer] = useState<HTMLElement>()
  const money = (cents: number) => formatters.nanoUsd(centsToNanoUsd(cents).toString())

  const triggerLabel = () => {
    if (ownCents !== null) {
      const amount = money(ownCents)
      return t`${amount} / month`
    }
    if (groupLimit) {
      const groupName = groupLimit.name
      const amount = money(groupLimit.cents)
      return t`From ${groupName}: ${amount}`
    }
    return t`No limit`
  }
  const inheritLabel = () => {
    if (target.kind === 'member' && groupLimit) {
      const amount = money(groupLimit.cents)
      return t`Use group limit (${amount})`
    }
    return t`No limit`
  }
  const label = triggerLabel()
  const minimum = money(1)
  const maximum = money(usageLimitMaxCents)

  return (
    <ResponsivePopover
      open={state.open}
      onOpenChange={state.setOpen}
      title={t`Usage limit for ${name}`}
      desktopMenu={{ align: 'end', className: 'w-72 max-w-[calc(100vw-2rem)]' }}
      mobileMenu={{ portalContainer }}
      trigger={
        <Button
          variant="outline"
          size="xs"
          className="max-w-40 tabular-nums"
          aria-label={t`Usage limit for ${name}: ${label}`}
          // At phone width a member or group panel is a Radix dialog: keep the sheet inside it, or the dialog's
          // focus trap pulls focus out of the amount field.
          onClick={(event) =>
            setPortalContainer(event.currentTarget.closest<HTMLElement>('[role="dialog"]') ?? undefined)
          }
        >
          <span className="truncate">{label}</span>
        </Button>
      }
    >
      <form
        className="flex flex-col gap-3 p-1 max-md:px-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!state.isInvalid) {
            state.save.mutate()
          }
        }}
      >
        <fieldset className="flex flex-col gap-2" disabled={state.save.isPending}>
          <legend className="sr-only">
            <Trans>Monthly usage limit</Trans>
          </legend>
          <label className="flex items-center gap-2 text-base">
            <input
              type="radio"
              name={radioName}
              className="accent-primary"
              checked={state.mode === 'inherit'}
              onChange={() => state.setMode('inherit')}
            />
            {inheritLabel()}
          </label>
          <label className="flex items-center gap-2 text-base">
            <input
              type="radio"
              name={radioName}
              className="accent-primary"
              checked={state.mode === 'custom'}
              onChange={() => state.setMode('custom')}
            />
            <Trans>Custom</Trans>
          </label>
          <div className="flex items-center gap-2 pl-6">
            <span aria-hidden="true">$</span>
            <Input
              inputMode="decimal"
              autoComplete="off"
              aria-label={t`Monthly limit in dollars`}
              aria-invalid={state.showsAmountError}
              disabled={state.mode !== 'custom'}
              value={state.text}
              onChange={(event) => state.setText(event.target.value)}
            />
            <span className="shrink-0 text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>per month</Trans>
            </span>
          </div>
          {state.showsAmountError && (
            <p role="alert" className="pl-6 text-[length:var(--font-size-sm)] text-destructive">
              <Trans>
                Enter an amount from {minimum} to {maximum}, with at most two decimals.
              </Trans>
            </p>
          )}
        </fieldset>
        <InlineError error={state.save.error} />
        <div className="flex justify-end gap-2">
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
