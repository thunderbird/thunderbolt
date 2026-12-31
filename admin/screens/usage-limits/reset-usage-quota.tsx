/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import type { UsageMemberRow } from '@shared/admin-api'
import { usageWindows } from '@shared/usage-limits'
import { InlineError } from '../../components/inline-error'
import { LimitChoice } from './usage-limit-control'
import { useResetUsageQuotaState } from './use-reset-usage-quota-state'

/** The caller chooses who gets the reset. The admin chooses the window before confirming. */
export const ResetUsageQuota = ({ target }: { target: UsageMemberRow['member'] | 'organization' }) => {
  const { t } = useLingui()
  const radioName = useId()
  const {
    everyone,
    name,
    open,
    choice,
    portalContainer,
    canConfirm,
    isPending,
    isSuccess,
    error,
    show,
    select,
    cancel,
    confirm,
  } = useResetUsageQuotaState(target)
  const labels = { '5h': t`Last 5 hours`, '7d': t`Last 7 days`, month: t`This month`, all: t`All limits` }
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={isPending}
        onClick={(event) => {
          // At phone width a member panel is a Radix dialog: keep the sheet inside it, or its focus trap
          // pulls focus out of the sheet.
          const portalContainer = event.currentTarget.closest<HTMLElement>('[role="dialog"]') ?? undefined
          show(portalContainer)
        }}
      >
        {everyone ? t`Reset everyone's quota` : t`Reset quota`}
      </Button>
      {isSuccess && (
        <p role="status">{everyone ? t`Quota reset for all registered users.` : t`Quota reset for ${name}.`}</p>
      )}
      <ConfirmActionDialog
        open={open}
        title={everyone ? t`Reset quota for all registered users?` : t`Reset quota for ${name}?`}
        description={
          <>
            <Trans>
              Usage before this reset will no longer count toward the selected limits. Reports and limit amounts stay
              the same. This can't be undone.
            </Trans>
            {everyone && (
              <span className="block">
                <Trans>Anonymous users are excluded.</Trans>
              </span>
            )}
          </>
        }
        confirmLabel={t`Reset quota`}
        confirmDisabled={!canConfirm}
        isPending={isPending}
        portalContainer={portalContainer}
        onCancel={cancel}
        onConfirm={confirm}
      >
        <fieldset role="radiogroup" aria-required="true" aria-labelledby={radioName} disabled={isPending}>
          <legend id={radioName} className="font-medium">
            <Trans>Which limits should reset?</Trans>
          </legend>
          {([...usageWindows, 'all'] as const).map((window) => (
            <LimitChoice
              key={window}
              required
              name={radioName}
              checked={choice === window}
              onChange={() => select(window)}
            >
              {labels[window]}
            </LimitChoice>
          ))}
        </fieldset>
        <InlineError error={error} />
      </ConfirmActionDialog>
    </div>
  )
}
