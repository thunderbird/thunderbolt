/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation } from '@tanstack/react-query'
import { useReducer } from 'react'
import type { ResetUsageQuotaBody, UsageMemberRow } from '@shared/admin-api'
import { useAdminApi } from '../../api/use-admin-api'
import { useRefreshUsage } from './use-refresh-usage'

type WindowChoice = ResetUsageQuotaBody['window']

type Sheet = { open: boolean; choice?: WindowChoice; portalContainer?: HTMLElement }

/** Require a window selection for each reset and keep the dialog open until the write succeeds. */
export const useResetUsageQuotaState = (target: UsageMemberRow['member'] | 'organization') => {
  const api = useAdminApi()
  const refresh = useRefreshUsage()
  const [{ open, choice, portalContainer }, update] = useReducer(
    (sheet: Sheet, change: Partial<Sheet>) => ({ ...sheet, ...change }),
    { open: false },
  )
  const everyone = target === 'organization'
  const name = everyone ? '' : target.name || target.email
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
  const canConfirm = !!choice && !reset.isPending
  return {
    everyone,
    name,
    open,
    choice,
    portalContainer,
    canConfirm,
    isPending: reset.isPending,
    isSuccess: reset.isSuccess,
    error: reset.error,
    show: (portalContainer?: HTMLElement) => {
      reset.reset()
      update({ open: true, choice: undefined, portalContainer })
    },
    select: (window: WindowChoice) => update({ choice: window }),
    cancel: () => {
      if (!reset.isPending) {
        update({ open: false })
      }
    },
    confirm: () => {
      if (canConfirm && choice) {
        reset.mutate(choice)
      }
    },
  }
}
