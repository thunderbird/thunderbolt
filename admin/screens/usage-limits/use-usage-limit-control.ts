/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useReducer } from 'react'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageLimitTarget } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { parseDollarsToCents } from './usage-limit-rules'

type Draft = { open: boolean; mode: 'inherit' | 'custom'; text: string }

type Action =
  | { type: 'open'; ownText: string | null }
  | { type: 'close' }
  | { type: 'mode'; mode: Draft['mode'] }
  | { type: 'text'; text: string }

/** Opening starts from the target's own limit, or from inheriting when it has none. */
const reducer = (draft: Draft, action: Action): Draft => {
  switch (action.type) {
    case 'open':
      return {
        open: true,
        mode: action.ownText === null ? 'inherit' : 'custom',
        text: action.ownText ?? '',
      }
    case 'close':
      return { ...draft, open: false }
    case 'mode':
      return { ...draft, mode: action.mode }
    case 'text':
      return { ...draft, text: action.text }
  }
}

type Options = {
  target: UsageLimitTarget
  /** The target's own saved limit in cents, or null when it has none. */
  ownCents: number | null
}

/** The limit popover's draft and its save: "inherit" removes the own limit, "custom" sets the typed amount. */
export const useUsageLimitControl = ({ target, ownCents }: Options) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const formatters = useFormatters()
  const [draft, dispatch] = useReducer(reducer, { open: false, mode: 'inherit', text: '' })
  const cents = draft.mode === 'custom' ? parseDollarsToCents(draft.text) : null
  const isInvalid = draft.mode === 'custom' && cents === null
  const save = useMutation({
    mutationFn: () => api.usageLimits.set({ target, monthlyLimitCents: cents }),
    onSuccess: () => {
      dispatch({ type: 'close' })
      return queryClient.invalidateQueries({ queryKey: adminQueryKeys.usage.all })
    },
  })

  return {
    ...draft,
    isInvalid,
    // An empty amount isn't an error yet: the admin has only just chosen Custom.
    showsAmountError: isInvalid && draft.text.trim() !== '',
    save,
    setOpen: (open: boolean) => {
      if (open) {
        save.reset()
      }
      // The saved amount is written as the placeholder is, with the locale's decimal separator.
      const ownText = ownCents === null ? null : formatters.centsAmount(ownCents)
      dispatch(open ? { type: 'open', ownText } : { type: 'close' })
    },
    setMode: (mode: Draft['mode']) => dispatch({ type: 'mode', mode }),
    setText: (text: string) => dispatch({ type: 'text', text }),
  }
}
