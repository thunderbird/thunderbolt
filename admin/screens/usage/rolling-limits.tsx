/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageQuotaSettings } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { PolicySwitch } from '../../components/policy-switch'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { AmountInput, parseDollarsToCents, useRefreshUsage } from '../usage-limits'
import { UsageQueryError } from './usage-query-error'
import { UsageSection } from './usage-section'

type Field = keyof UsageQuotaSettings
type Draft = Partial<Record<Field, { enabled: boolean; text: string; blurred?: boolean }>>

/** Format the fractional part separately so large imported limits never lose a cent. */
const amountText = (cents: number | null, centsAmount: (value: number) => string) => {
  if (cents === null) {
    return ''
  }
  const digits = String(cents).padStart(3, '0')
  return cents % 100 === 0
    ? digits.slice(0, -2)
    : digits.slice(0, -2) + (centsAmount(1).includes(',') ? ',' : '.') + digits.slice(-2)
}

const RollingForm = ({ settings }: { settings: UsageQuotaSettings }) => {
  const { t } = useLingui()
  const { centsAmount } = useFormatters()
  const api = useAdminApi()
  const client = useQueryClient()
  const refresh = useRefreshUsage()
  const [draft, setDraft] = useState<Draft>({})
  const groups = [
    {
      label: t`Anonymous users`,
      fields: [
        {
          key: 'anonymousFiveHourCents',
          period: t`Last 5 hours`,
          label: t`Anonymous users, last 5 hours`,
          amount: t`Anonymous 5-hour limit in dollars`,
        },
        {
          key: 'anonymousSevenDayCents',
          period: t`Last 7 days`,
          label: t`Anonymous users, last 7 days`,
          amount: t`Anonymous 7-day limit in dollars`,
        },
      ],
    },
    {
      label: t`Registered users`,
      fields: [
        {
          key: 'registeredFiveHourCents',
          period: t`Last 5 hours`,
          label: t`Registered users, last 5 hours`,
          amount: t`Registered 5-hour limit in dollars`,
        },
        {
          key: 'registeredSevenDayCents',
          period: t`Last 7 days`,
          label: t`Registered users, last 7 days`,
          amount: t`Registered 7-day limit in dollars`,
        },
      ],
    },
  ] as const
  const patch: Partial<UsageQuotaSettings> = {}
  const invalid = new Set<Field>()
  for (const key of Object.keys(draft) as Field[]) {
    const field = draft[key]
    if (!field) {
      continue
    }
    const cents = field.enabled ? parseDollarsToCents(field.text, Number.MAX_SAFE_INTEGER) : null
    if (field.enabled && cents === null) {
      invalid.add(key)
    } else if (cents !== settings[key]) {
      patch[key] = cents
    }
  }
  const save = useMutation({
    // A save paused offline would land on reconnect, after the form closed, over later changes.
    networkMode: 'always',
    mutationFn: () => api.usageQuotas.update(patch),
    onSuccess: (saved) => {
      client.setQueryData(adminQueryKeys.usage.quotas, saved)
      setDraft({})
      return refresh()
    },
  })
  const canSave = !save.isPending && invalid.size === 0 && Object.keys(patch).length > 0
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSave) {
          save.mutate()
        }
      }}
    >
      <div className="grid gap-6 md:grid-cols-2">
        {groups.map((group) => (
          <fieldset className="flex min-w-0 flex-col gap-3" key={group.label}>
            <legend className="mb-3 font-medium">{group.label}</legend>
            {group.fields.map(({ key, period, label, amount }) => {
              const saved = { enabled: settings[key] !== null, text: amountText(settings[key], centsAmount) }
              const field: NonNullable<Draft[Field]> = draft[key] ?? saved
              // An empty field the admin has not left yet still blocks Save, without an error.
              const showError = invalid.has(key) && (field.text !== '' || field.blurred === true)
              // An undone edit must leave the draft, or a refetched value would later be overwritten with it.
              const drop = () => {
                const { [key]: _, ...rest } = draft
                setDraft(rest)
              }
              const edit = (change: Partial<typeof field>) => {
                save.reset()
                const next = { ...field, ...change }
                const undone = next.enabled ? saved.enabled && next.text === saved.text : !saved.enabled
                if (undone) {
                  drop()
                  return
                }
                setDraft({ ...draft, [key]: next })
              }
              return (
                <div key={key} className="flex flex-col gap-1.5">
                  <PolicySwitch
                    id={key}
                    label={
                      <>
                        <span aria-hidden="true">{period}</span>
                        <span className="sr-only">{label}</span>
                      </>
                    }
                    description={field.enabled ? null : <Trans>Off</Trans>}
                    checked={field.enabled}
                    disabled={save.isPending}
                    onCheckedChange={(enabled) => edit({ enabled })}
                  />
                  {field.enabled && (
                    <AmountInput
                      aria-label={amount}
                      className="w-full max-w-56"
                      value={field.text}
                      aria-invalid={showError}
                      disabled={save.isPending}
                      onChange={(event) => edit({ text: event.target.value })}
                      // The same amount typed another way ("10.00") is only known to be an undo once typing ends.
                      onBlur={() => {
                        if (
                          saved.enabled &&
                          parseDollarsToCents(field.text, Number.MAX_SAFE_INTEGER) === settings[key]
                        ) {
                          drop()
                        } else {
                          setDraft({ ...draft, [key]: { ...field, blurred: true } })
                        }
                      }}
                    />
                  )}
                  {showError && (
                    <p role="alert" className="text-destructive">
                      <Trans>Enter a positive dollar amount with up to two decimal places.</Trans>
                    </p>
                  )}
                </div>
              )
            })}
          </fieldset>
        ))}
      </div>
      <p className="text-muted-foreground">
        <Trans>Turning a limit back on counts usage still in that window.</Trans>
      </p>
      <InlineError error={save.error} />
      {save.isSuccess && (
        <p role="status">
          <Trans>Rolling limits saved.</Trans>
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={save.isPending}
          onClick={() => {
            save.reset()
            setDraft({})
          }}
        >
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" disabled={!canSave} isLoading={save.isPending}>
          <Trans>Save changes</Trans>
        </Button>
      </div>
    </form>
  )
}

export const RollingLimits = () => {
  const api = useAdminApi()
  const query = useQuery({ queryKey: adminQueryKeys.usage.quotas, queryFn: api.usageQuotas.get })
  return (
    <UsageSection title={<Trans>Rolling limits</Trans>}>
      <p>
        <Trans>
          Each limit applies to one account. Managed models count toward these limits. Organization agents don't.
        </Trans>
      </p>
      {query.error && <UsageQueryError error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <ListSkeleton variant="flat" />}
      {query.data && <RollingForm settings={query.data} />}
    </UsageSection>
  )
}
