/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { ResolveUsageRequestBody, UsageRequest } from '@shared/admin-api'
import { centsToNanoUsd, usageLimitRatio } from '@shared/usage-limits'
import { AdminApiError } from '../../api/client'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { monthlyMeter, parseDollarsToCents, useRefreshUsage } from '../usage-limits'

/** Check current usage and resolve a request for a monthly raise or rolling reset. */
export const useReviewUsageRequestState = (request: UsageRequest, onClose: (message?: string) => void) => {
  const { t, i18n } = useLingui()
  const api = useAdminApi()
  const refresh = useRefreshUsage()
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
  const canApprove = !pending && usage.isSuccess && (!monthly || !!(reached && valid))
  return {
    name,
    userId,
    monthly,
    usage,
    row,
    off,
    showStatus: usage.isSuccess && (monthly || quotas.isSuccess) && (off || !reached),
    showAmount: monthly && reached,
    text,
    setText,
    invalid: !!text && !valid,
    invalidAmount: cents === null,
    pending,
    dismissing: pending && resolve.variables?.action === 'dismiss',
    error: resolve.error,
    canApprove,
    approve: () => {
      if (!canApprove) {
        return
      }
      if (!monthly) {
        resolve.mutate({ action: 'reset' })
      } else if (cents !== null) {
        resolve.mutate({ action: 'raise', limitCents: cents })
      }
    },
    dismiss: () => resolve.mutate({ action: 'dismiss' }),
    cancel: () => {
      if (!pending) {
        onClose()
      }
    },
  }
}
