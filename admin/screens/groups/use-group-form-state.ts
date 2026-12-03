/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useReducer, useRef } from 'react'
import { adminPageSize, type AdminGroup, type AdminMember, type UpdateGroupBody } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'
import { useIsMounted } from '../../api/use-is-mounted'
import type { GroupPanelState } from './use-group-panel-state'
import { useDebounce } from '@/hooks/use-debounce'
import { searchDebounceMs } from '../../api/search-debounce'

/** A person the form adds or keeps: enough to show them before the group's own list does. */
export type DraftMember = { userId: string; label: string; detail?: string }

type GroupDraft = {
  name: string
  description: string
  /** Members to add on save, in the order they were picked. */
  added: DraftMember[]
  /** Current members to remove on save. */
  removed: string[]
}

type Touched = { name: boolean; description: boolean }

type GroupFormFields = {
  draft: GroupDraft
  touched: Touched
  search: string
  /** A current member whose removal waits for the admin to confirm it. */
  pendingRemoval: string | null
}

type GroupFormAction =
  | { type: 'edit'; field: keyof Touched; value: string }
  | { type: 'follow'; saved: Partial<GroupDraft> }
  | { type: 'members'; added: DraftMember[]; removed: string[] }
  | { type: 'search'; value: string }
  | { type: 'removalRequested'; userId: string }
  | { type: 'removalCancelled' }
  | { type: 'removalConfirmed' }

/** The form's fields: an admin's edit marks the field touched, so it stops following the saved value. */
const groupFormReducer = (state: GroupFormFields, action: GroupFormAction): GroupFormFields => {
  switch (action.type) {
    case 'edit':
      return {
        ...state,
        draft: { ...state.draft, [action.field]: action.value },
        touched: { ...state.touched, [action.field]: true },
      }
    case 'follow':
      return { ...state, draft: { ...state.draft, ...action.saved } }
    case 'members':
      return { ...state, draft: { ...state.draft, added: action.added, removed: action.removed } }
    case 'search':
      return { ...state, search: action.value }
    case 'removalRequested':
      return { ...state, pendingRemoval: action.userId }
    case 'removalCancelled':
      return { ...state, pendingRemoval: null }
    case 'removalConfirmed':
      return {
        ...state,
        draft: state.pendingRemoval
          ? { ...state.draft, removed: [...state.draft.removed, state.pendingRemoval] }
          : state.draft,
        pendingRemoval: null,
      }
  }
}

/**
 * What a save has applied to the group so far. A save that creates a group and then fails keeps
 * this, so the retry updates that group and runs only the steps that didn't finish.
 */
type AppliedGroup = { group: AdminGroup; memberIds: string[] }

/**
 * The edit or create form of a group: name, description and the members, held as a draft and
 * applied together on Save. For a group that exists, Save sends only what this admin
 * changed, so a field they left alone never undoes another admin's edit to it.
 */
export const useGroupFormState = (
  panel: GroupPanelState,
  { onDirtyChange, onSaved }: { onDirtyChange: (dirty: boolean) => void; onSaved: (groupId: string) => void },
) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const group: AdminGroup | undefined = panel.group.data
  const isNew = panel.groupId === null
  const savedName = group?.name ?? ''
  const savedDescription = group?.description ?? ''
  const [state, dispatch] = useReducer(groupFormReducer, undefined, () => ({
    draft: { name: savedName, description: savedDescription, added: [], removed: [] },
    touched: { name: false, description: false },
    search: '',
    pendingRemoval: null,
  }))
  const { draft, touched, search } = state
  // Until the admin edits them, the fields follow the saved values: they load after the form
  // opens, and a refresh may bring in another admin's change.
  const followed = {
    ...(!touched.name && draft.name !== savedName && { name: savedName }),
    ...(!touched.description && draft.description !== savedDescription && { description: savedDescription }),
  }
  if (Object.keys(followed).length > 0) {
    dispatch({ type: 'follow', saved: followed })
  }
  const q = useDebounce(search.trim(), searchDebounceMs) || undefined
  const created = useRef<AppliedGroup | null>(null)
  const mounted = useIsMounted()

  const memberIds = new Set(panel.members.items.map((member) => member.userId))
  const candidateList = useCursorList<AdminMember>({
    queryKey: adminQueryKeys.members.list(q),
    fetchPage: (cursor) => api.members.list({ q, cursor, limit: adminPageSize }),
  })

  const name = draft.name.trim()
  const description = draft.description.trim()
  /** The people picked in this edit, without any a refetch shows are in the group already. */
  const pickedOf = (next: GroupDraft) => next.added.filter((member) => !memberIds.has(member.userId))
  const isDraftDirty = (next: GroupDraft) =>
    next.name.trim() !== savedName ||
    next.description.trim() !== savedDescription ||
    pickedOf(next).length > 0 ||
    next.removed.length > 0

  const update = (action: GroupFormAction) => {
    dispatch(action)
    onDirtyChange(isDraftDirty(groupFormReducer(state, action).draft))
  }

  /** Create the group, or update what changed on the one this form edits or an earlier save created. */
  const saveDetails = async (base: AdminGroup | null): Promise<AdminGroup> => {
    if (!base) {
      return api.groups.create({ name, description })
    }
    const edited: UpdateGroupBody = {
      ...(name !== base.name && { name }),
      ...(description !== (base.description ?? '') && { description }),
    }
    return Object.keys(edited).length > 0 ? api.groups.update(base.id, edited) : base
  }

  const save = useMutation({
    mutationFn: async (): Promise<string> => {
      const base = group ? { group, memberIds: [...memberIds] } : created.current
      const saved = await saveDetails(base?.group ?? null)
      const applied: AppliedGroup = { memberIds: [], ...base, group: saved }
      if (!group) {
        created.current = applied
      }
      queryClient.setQueryData(adminQueryKeys.groups.detail(saved.id), saved)
      // A group this form created holds only the people picked for it: anyone an earlier failed save
      // added and the admin has since taken off the list goes.
      const wantedIds = new Set(
        [...(group ? memberIds : []), ...draft.added.map((member) => member.userId)].filter(
          (userId) => !draft.removed.includes(userId),
        ),
      )
      for (const member of draft.added.filter((added) => !applied.memberIds.includes(added.userId))) {
        await api.groups.addMember(saved.id, member.userId)
        applied.memberIds = [...applied.memberIds, member.userId]
      }
      for (const userId of applied.memberIds.filter((id) => !wantedIds.has(id))) {
        await api.groups.removeMember(saved.id, userId)
        applied.memberIds = applied.memberIds.filter((id) => id !== userId)
      }
      return saved.id
    },
    // A save that fails halfway has still applied its first steps, so refresh either way.
    onSettled: () =>
      Promise.all(
        [adminQueryKeys.groups.all, adminQueryKeys.members.all].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
    // Only the form that started the save may reselect the group or clear the page's dirty flag:
    // once the admin moved to another form, that would drop its unsaved edits.
    onSuccess: (groupId) => {
      if (mounted.current) {
        onDirtyChange(false)
        onSaved(groupId)
      }
    },
  })

  const picked = pickedOf(draft)
  const pickedIds = new Set(picked.map((member) => member.userId))
  /** Members matching the search who aren't in the group or already picked. */
  const candidates = candidateList.items.filter(
    (member) =>
      (!memberIds.has(member.userId) || draft.removed.includes(member.userId)) && !pickedIds.has(member.userId),
  )
  // A page of matches can all be people already in the group: read on until one is left to pick.
  const needsMore = candidates.length === 0 && candidateList.hasMore && !candidateList.isLoadingMore
  const loadMoreCandidates = useEffectEvent(candidateList.loadMore)
  useEffect(() => {
    if (needsMore) {
      loadMoreCandidates()
    }
  }, [needsMore, candidateList.items.length])
  const pendingMember = panel.members.items.find((member) => member.userId === state.pendingRemoval)
  // A refetch that took the person out of the group leaves nothing to confirm.
  if (state.pendingRemoval && !pendingMember) {
    dispatch({ type: 'removalCancelled' })
  }
  return {
    draft,
    picked,
    isNew,
    canSave: name !== '' && (isNew || isDraftDirty(draft)) && !save.isPending,
    save,
    setName: (value: string) => update({ type: 'edit', field: 'name', value }),
    setDescription: (value: string) => update({ type: 'edit', field: 'description', value }),
    search,
    setSearch: (value: string) => dispatch({ type: 'search', value }),
    isSearching: candidateList.isFetching,
    candidates,
    addMembers: (members: DraftMember[]) =>
      update({
        type: 'members',
        added: [...draft.added, ...members.filter((member) => !memberIds.has(member.userId))],
        removed: draft.removed.filter((userId) => !members.some((member) => member.userId === userId)),
      }),
    /**
     * Take a person picked in this edit off the list at once. A current member only comes off once
     * the admin confirms it; either way the change applies on Save.
     */
    removeMember: (userId: string) =>
      pickedIds.has(userId)
        ? update({
            type: 'members',
            added: draft.added.filter((member) => member.userId !== userId),
            removed: draft.removed,
          })
        : dispatch({ type: 'removalRequested', userId }),
    /** The removal waiting for a confirm: who leaves which group. */
    pendingRemoval: pendingMember ? { person: pendingMember.name || pendingMember.email, group: savedName } : null,
    confirmRemoval: () => update({ type: 'removalConfirmed' }),
    cancelRemoval: () => dispatch({ type: 'removalCancelled' }),
  }
}

export type GroupFormState = ReturnType<typeof useGroupFormState>
