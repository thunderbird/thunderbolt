/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import {
  ResponsiveModal,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalCancel,
} from '@/components/ui/responsive-modal'
import { useFormatters } from '@/i18n/use-formatters'
import type { ResolveUsageRequestBody, UsageRequest } from '@shared/admin-api'
import { centsToNanoUsd, usageLimitMaxCents, usageLimitRatio } from '@shared/usage-limits'
import { AdminApiError } from '../../api/client'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { usagePath } from '../../api/usage-url'
import { useAdminApi } from '../../api/use-admin-api'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import {
  MemberUsageMeters,
  MonthlyAmountInput,
  monthlyMeter,
  parseDollarsToCents,
  useRefreshUsage,
} from '../usage-limits'
import { UsageQueryError } from './usage-query-error'

type Props = {
  request: UsageRequest
  onClose: (message?: string) => void
}

export const ReviewUsageRequest = ({ request, onClose }: Props) => {
  const { t, i18n } = useLingui()
  const api = useAdminApi()
  const refresh = useRefreshUsage()
  const { centsUsd } = useFormatters()
  const [text, setText] = useState('')
  const { member, window } = request
  const name = member.name || member.email
  const userId = member.id
  const monthly = window === 'month'
  const usage = useQuery({
    queryKey: adminQueryKeys.usage.members({ userId }),
    queryFn: () => api.usage.members({ userId }),
  })
  // A member row has no rolling meter when the limit is off and also when nothing was spent: the settings tell which.
  const quotas = useQuery({
    queryKey: adminQueryKeys.usage.quotas,
    queryFn: api.usageQuotas.get,
    enabled: !monthly,
  })
  const row = usage.data?.items[0]
  const meter = row && (monthly ? monthlyMeter(row) : window === '5h' ? row.fiveHour : row.sevenDay)
  const reached = meter && (usageLimitRatio(meter.spentNanoUsd, meter.limitCents) ?? 0) >= 1
  const off = monthly
    ? meter?.limitCents === null
    : quotas.data?.[window === '5h' ? 'registeredFiveHourCents' : 'registeredSevenDayCents'] === null
  const cents = parseDollarsToCents(text)
  const minimum = centsUsd(1)
  const maximum = centsUsd(usageLimitMaxCents)
  const valid =
    cents !== null &&
    meter &&
    meter.limitCents !== null &&
    cents > meter.limitCents &&
    centsToNanoUsd(cents) > BigInt(meter.spentNanoUsd)
  const resolve = useMutation({
    // A paused decision would run on reconnect, long after the admin gave up on it.
    networkMode: 'always',
    mutationFn: (body: ResolveUsageRequestBody) => api.usageRequests.resolve(request.id, body),
    onSuccess: (_, body) => {
      onClose(
        body.action === 'dismiss'
          ? t`Request dismissed.`
          : body.action === 'raise'
            ? t`Limit raised.`
            : t`Quota reset for ${name}.`,
      )
      return refresh()
    },
    onError: async (error) => {
      if (error instanceof AdminApiError && (error.status === 409 || error.status === 404)) {
        // Nothing left to decide. Other refusals keep the dialog open, where the error and fresh usage show.
        if (error.code === 'USAGE_REQUEST_RESOLVED' || error.code === 'USAGE_REQUEST_NOT_FOUND') {
          onClose(i18n._(getAdminErrorMessage(error)))
        }
        await refresh()
      }
    },
  })
  const pending = resolve.isPending
  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => {
        if (!open && !pending) {
          onClose()
        }
      }}
    >
      <ResponsiveModalHeader>
        <ResponsiveModalTitle className="wrap-anywhere">
          <Trans>Usage request from {name}</Trans>
        </ResponsiveModalTitle>
        <ResponsiveModalDescription>
          {monthly ? (
            <Trans>This sets a monthly limit for this member and overrides any group limit.</Trans>
          ) : window === '5h' ? (
            <Trans>Resetting gives this member a fresh 5-hour allowance. The limit stays the same for everyone.</Trans>
          ) : (
            <Trans>Resetting gives this member a fresh 7-day allowance. The limit stays the same for everyone.</Trans>
          )}
        </ResponsiveModalDescription>
      </ResponsiveModalHeader>
      <ResponsiveModalContent className="flex flex-col gap-4">
        {usage.isPending && <ListSkeleton variant="flat" />}
        {usage.error && <UsageQueryError error={usage.error} onRetry={() => void usage.refetch()} />}
        {row && <MemberUsageMeters row={row} />}
        <Link className="self-start underline" to={usagePath({ userId })}>
          <Trans>View usage</Trans>
        </Link>
        {usage.isSuccess && (monthly || quotas.isSuccess) && (off || !reached) && (
          <p>{off ? <Trans>This limit is off.</Trans> : <Trans>This member is below the limit again.</Trans>}</p>
        )}
        {monthly && reached && (
          <>
            <label className="flex flex-col gap-2">
              <Trans>New limit in dollars</Trans>
              <MonthlyAmountInput
                aria-label={t`New limit in dollars`}
                disabled={pending}
                value={text}
                onChange={(event) => setText(event.target.value)}
                aria-invalid={!!text && !valid}
              />
            </label>
            {text && !valid && (
              <p role="alert" className="text-destructive">
                {cents === null ? (
                  <Trans>
                    Enter an amount from {minimum} to {maximum}, with at most two decimals.
                  </Trans>
                ) : (
                  <Trans>Enter more than the current limit and the amount already used.</Trans>
                )}
              </p>
            )}
          </>
        )}
        <InlineError error={resolve.error} />
      </ResponsiveModalContent>
      <div className="flex flex-wrap justify-end gap-2">
        <ResponsiveModalCancel disabled={pending} onClick={() => onClose()} />
        <Button
          variant="outline"
          disabled={pending}
          isLoading={pending && resolve.variables?.action === 'dismiss'}
          onClick={() => resolve.mutate({ action: 'dismiss' })}
        >
          <Trans>Dismiss request</Trans>
        </Button>
        <Button
          disabled={pending || !usage.isSuccess || (monthly && (!reached || !valid))}
          isLoading={pending && resolve.variables?.action !== 'dismiss'}
          onClick={() => {
            if (!monthly) {
              resolve.mutate({ action: 'reset' })
            } else if (cents !== null) {
              resolve.mutate({ action: 'raise', limitCents: cents })
            }
          }}
        >
          {monthly ? t`Raise limit` : t`Reset quota`}
        </Button>
      </div>
    </ResponsiveModal>
  )
}
