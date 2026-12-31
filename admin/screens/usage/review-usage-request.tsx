/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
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
import type { UsageRequest } from '@shared/admin-api'
import { usageLimitMaxCents } from '@shared/usage-limits'
import { usagePath } from '../../api/usage-url'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { MemberUsageMeters, MonthlyAmountInput } from '../usage-limits'
import { useReviewUsageRequestState } from './use-review-usage-request-state'
import { UsageQueryError } from './usage-query-error'

type Props = {
  request: UsageRequest
  onClose: (message?: string) => void
}

export const ReviewUsageRequest = ({ request, onClose }: Props) => {
  const { t } = useLingui()
  const { centsUsd } = useFormatters()
  const minimum = centsUsd(1)
  const maximum = centsUsd(usageLimitMaxCents)
  const {
    name,
    userId,
    monthly,
    usage,
    row,
    off,
    showStatus,
    showAmount,
    text,
    setText,
    invalid,
    invalidAmount,
    pending,
    dismissing,
    error,
    canApprove,
    approve,
    dismiss,
    cancel,
  } = useReviewUsageRequestState(request, onClose)
  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => {
        if (!open) {
          cancel()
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
          ) : request.window === '5h' ? (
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
        {showStatus && (
          <p>{off ? <Trans>This limit is off.</Trans> : <Trans>This member is below the limit again.</Trans>}</p>
        )}
        {showAmount && (
          <>
            <label className="flex flex-col gap-2">
              <Trans>New limit in dollars</Trans>
              <MonthlyAmountInput
                aria-label={t`New limit in dollars`}
                disabled={pending}
                value={text}
                onChange={(event) => setText(event.target.value)}
                aria-invalid={invalid}
              />
            </label>
            {invalid && (
              <p role="alert" className="text-destructive">
                {invalidAmount ? (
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
        <InlineError error={error} />
      </ResponsiveModalContent>
      <div className="flex flex-wrap justify-end gap-2">
        <ResponsiveModalCancel disabled={pending} onClick={cancel} />
        <Button variant="outline" disabled={pending} isLoading={dismissing} onClick={dismiss}>
          <Trans>Dismiss request</Trans>
        </Button>
        <Button disabled={!canApprove} isLoading={pending && !dismissing} onClick={approve}>
          {monthly ? t`Raise limit` : t`Reset quota`}
        </Button>
      </div>
    </ResponsiveModal>
  )
}
