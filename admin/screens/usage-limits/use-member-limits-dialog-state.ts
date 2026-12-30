/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useReducer } from 'react'
import { adminPageSize, type AdminMember } from '@shared/admin-api'
import { usageLimitBulkMaxMembers } from '@shared/usage-limits'
import { useDebounce } from '@/hooks/use-debounce'
import { adminQueryKeys } from '../../api/query-keys'
import { searchDebounceMs } from '../../api/search-debounce'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'
import { useIsMounted } from '../../api/use-is-mounted'
import { parseDollarsToCents } from './usage-limit-rules'

/** A picked member: enough to list them after the search that found them has changed. */
export type PickedMember = { userId: string; label: string; detail?: string }

type Draft = {
  search: string
  picked: PickedMember[]
  /** "custom" sets the typed amount on everyone picked; "remove" drops each one's own limit. */
  mode: 'custom' | 'remove'
  text: string
}

type Action =
  | { type: 'search'; search: string }
  | { type: 'picked'; picked: PickedMember[] }
  | { type: 'mode'; mode: Draft['mode'] }
  | { type: 'text'; text: string }

/** Applies one field change to the dialog's draft. */
const reducer = (draft: Draft, action: Action): Draft => {
  switch (action.type) {
    case 'search':
      return { ...draft, search: action.search }
    case 'picked':
      return { ...draft, picked: action.picked }
    case 'mode':
      return { ...draft, mode: action.mode }
    case 'text':
      return { ...draft, text: action.text }
  }
}

/** A member search result as a picked chip: named by display name, with the email as detail when there is one. */
const toPicked = (member: AdminMember): PickedMember => ({
  userId: member.userId,
  label: member.name || member.email,
  detail: member.name ? member.email : undefined,
})

/**
 * The bulk member limit dialog's draft and its save: the members picked from a server search, up to
 * `usageLimitBulkMaxMembers`, and one monthly limit, or none of their own, applied to all of them at once.
 */
export const useMemberLimitsDialogState = ({ onSaved }: { onSaved: () => void }) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [draft, dispatch] = useReducer(reducer, { search: '', picked: [], mode: 'custom', text: '' })
  const typed = draft.search.trim()
  const debounced = useDebounce(typed, searchDebounceMs)
  const q = debounced || undefined
  const matches = useCursorList<AdminMember>({
    queryKey: adminQueryKeys.members.list(q),
    fetchPage: (cursor) => api.members.list({ q, cursor, limit: adminPageSize }),
  })
  // Until the results answer what is typed, the list still shows the previous search,
  // and picking from it would pick the wrong member. A paused (offline) fetch isn't fetching,
  // so the placeholder flag is what catches it. Loading the next page of the same search doesn't
  // count: the options shown still answer what is typed.
  const isSettled = typed === debounced && (!matches.isFetching || matches.isLoadingMore) && !matches.isPlaceholderData
  const cents = draft.mode === 'custom' ? parseDollarsToCents(draft.text) : null
  const isAmountInvalid = draft.mode === 'custom' && cents === null
  const isFull = draft.picked.length >= usageLimitBulkMaxMembers
  // The list offers a member only while this holds, so every option the admin can click is honoured.
  const canPick = isSettled && !isFull
  const pickedIds = new Set(draft.picked.map((member) => member.userId))
  const mounted = useIsMounted()
  const save = useMutation({
    mutationFn: () => api.usageLimits.setMembers({ userIds: [...pickedIds], monthlyLimitCents: cents }),
    onSuccess: () => {
      // A save that outlives its dialog must not close the next opening; the cache still refreshes.
      if (mounted.current) {
        onSaved()
      }
      return queryClient.invalidateQueries({ queryKey: adminQueryKeys.usage.all })
    },
  })

  return {
    ...draft,
    matches: matches.items,
    isSearching: !isSettled,
    searchError: matches.error,
    // Offered only once settled, so it never loads a page of a search the input has moved past.
    hasMore: isSettled && matches.hasMore,
    isLoadingMore: matches.isLoadingMore,
    loadMore: matches.loadMore,
    isFull,
    /** Whether a member not yet picked can be picked now; picked members can always be unpicked. */
    canPick,
    isAmountInvalid,
    // An empty amount isn't an error yet: the admin hasn't typed one.
    showsAmountError: isAmountInvalid && draft.text.trim() !== '',
    canSave: draft.picked.length > 0 && !isAmountInvalid && !save.isPending,
    save,
    setSearch: (search: string) => dispatch({ type: 'search', search }),
    /**
     * Pick a member from the search, or unpick one already picked. A pick does nothing while `canPick` is false.
     */
    toggleMember: (userId: string) => {
      if (pickedIds.has(userId)) {
        dispatch({ type: 'picked', picked: draft.picked.filter((member) => member.userId !== userId) })
        return
      }
      const member = matches.items.find((match) => match.userId === userId)
      if (member && canPick) {
        dispatch({ type: 'picked', picked: [...draft.picked, toPicked(member)] })
      }
    },
    setMode: (mode: Draft['mode']) => dispatch({ type: 'mode', mode }),
    setText: (text: string) => dispatch({ type: 'text', text }),
  }
}
