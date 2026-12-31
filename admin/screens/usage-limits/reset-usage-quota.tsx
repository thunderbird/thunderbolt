/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useMutation } from '@tanstack/react-query'
import { useId, useReducer } from 'react'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import type { ResetUsageQuotaBody, UsageMemberRow } from '@shared/admin-api'
import { usageWindows } from '@shared/usage-limits'
import { useAdminApi } from '../../api/use-admin-api'
import { InlineError } from '../../components/inline-error'
import { LimitChoice } from './usage-limit-control'
import { useRefreshUsage } from './use-refresh-usage'

type WindowChoice = ResetUsageQuotaBody['window']

type Sheet = { open: boolean; choice?: WindowChoice; portalContainer?: HTMLElement }

/** The caller chooses who gets the reset. The admin chooses the window before confirming. */
export const ResetUsageQuota = ({ target }: { target: UsageMemberRow['member'] | 'organization' }) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const refresh = useRefreshUsage()
  const radioName = useId()
  const [{ open, choice, portalContainer }, update] = useReducer(
    (sheet: Sheet, change: Partial<Sheet>) => ({ ...sheet, ...change }),
    { open: false },
  )
  const everyone = target === 'organization'
  const name = everyone ? '' : target.name || target.email
  const labels = { '5h': t`Last 5 hours`, '7d': t`Last 7 days`, month: t`This month`, all: t`All limits` }
  const reset = useMutation({
    // A paused reset would run on reconnect, long after the admin gave up on it.
    networkMode: 'always',
    mutationFn: (window: WindowChoice) =>
      api.usageQuotas.reset({
        target: everyone ? { kind: 'organization' } : { kind: 'member', userId: target.id },
        window,
      }),
    onSuccess: () => {
      update({ open: false })
      return refresh()
    },
  })
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={reset.isPending}
        onClick={(event) => {
          // At phone width a member panel is a Radix dialog: keep the sheet inside it, or its focus trap
          // pulls focus out of the sheet.
          const portalContainer = event.currentTarget.closest<HTMLElement>('[role="dialog"]') ?? undefined
          reset.reset()
          update({ open: true, choice: undefined, portalContainer })
        }}
      >
        {everyone ? t`Reset everyone's quota` : t`Reset quota`}
      </Button>
      {reset.isSuccess && (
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
        confirmDisabled={!choice || reset.isPending}
        isPending={reset.isPending}
        portalContainer={portalContainer}
        onCancel={() => {
          if (!reset.isPending) {
            update({ open: false })
          }
        }}
        onConfirm={() => {
          if (choice) {
            reset.mutate(choice)
          }
        }}
      >
        <fieldset role="radiogroup" aria-required="true" aria-labelledby={radioName} disabled={reset.isPending}>
          <legend id={radioName} className="font-medium">
            <Trans>Which limits should reset?</Trans>
          </legend>
          {([...usageWindows, 'all'] as const).map((window) => (
            <LimitChoice
              key={window}
              required
              name={radioName}
              checked={choice === window}
              onChange={() => update({ choice: window })}
            >
              {labels[window]}
            </LimitChoice>
          ))}
        </fieldset>
        <InlineError error={reset.error} />
      </ConfirmActionDialog>
    </div>
  )
}
