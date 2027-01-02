/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import type { UsageQuotaSettings } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { PolicySwitch } from '../../components/policy-switch'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { AmountInput } from '../usage-limits'
import { UsageQueryError } from './usage-query-error'
import { UsageSection } from './usage-section'
import { useRollingFormState } from './use-rolling-form-state'

const RollingForm = ({ settings }: { settings: UsageQuotaSettings }) => {
  const { t } = useLingui()
  const { getField, canSave, isPending, isSuccess, error, submit, cancel } = useRollingFormState(settings)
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
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <div className="grid gap-6 md:grid-cols-2">
        {groups.map((group) => (
          <fieldset className="flex min-w-0 flex-col gap-3" key={group.label}>
            <legend className="mb-3 font-medium">{group.label}</legend>
            {group.fields.map(({ key, period, label, amount }) => {
              const { enabled, text, showError, edit, blur } = getField(key)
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
                    description={enabled ? null : <Trans>Off</Trans>}
                    checked={enabled}
                    disabled={isPending}
                    onCheckedChange={(enabled) => edit({ enabled })}
                  />
                  {enabled && (
                    <AmountInput
                      aria-label={amount}
                      className="w-full max-w-56"
                      value={text}
                      aria-invalid={showError}
                      disabled={isPending}
                      onChange={(event) => edit({ text: event.target.value })}
                      onBlur={blur}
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
      <InlineError error={error} />
      {isSuccess && (
        <p role="status">
          <Trans>Rolling limits saved.</Trans>
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={isPending} onClick={cancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" disabled={!canSave} isLoading={isPending}>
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
