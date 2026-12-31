/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageQuotaSettings } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { parseDollarsToCents, useRefreshUsage } from '../usage-limits'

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

/** Track rolling limit edits and save only values that differ from the latest settings. */
export const useRollingFormState = (settings: UsageQuotaSettings) => {
  const { centsAmount } = useFormatters()
  const api = useAdminApi()
  const client = useQueryClient()
  const refresh = useRefreshUsage()
  const [draft, setDraft] = useState<Draft>({})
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

  const getField = (key: Field) => {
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
    // The same amount typed another way ("10.00") is only known to be an undo once typing ends.
    const blur = () => {
      if (saved.enabled && parseDollarsToCents(field.text, Number.MAX_SAFE_INTEGER) === settings[key]) {
        drop()
      } else {
        setDraft({ ...draft, [key]: { ...field, blurred: true } })
      }
    }
    return { ...field, showError, edit, blur }
  }

  return {
    getField,
    canSave,
    isPending: save.isPending,
    isSuccess: save.isSuccess,
    error: save.error,
    submit: () => {
      if (canSave) {
        save.mutate()
      }
    },
    cancel: () => {
      save.reset()
      setDraft({})
    },
  }
}
