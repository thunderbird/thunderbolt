/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useReducer } from 'react'
import { adminPageMaxSize, adminRole, type AdminMember, type LocalGroup } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useIsMounted } from '../../api/use-is-mounted'
import { isAdmin, isNameIdpManaged } from './member-rules'

type MemberDraft = { name: string; isAdmin: boolean; groupIds: string[] }

/** Which fields the admin has edited. For the groups, the ids they started editing from. */
type Touched = { name: boolean; isAdmin: boolean; groupIds: string[] | null }

type MemberFormFields = { draft: MemberDraft; touched: Touched }

type MemberFormAction =
  | { type: 'follow'; saved: Partial<MemberDraft> }
  | { type: 'edit'; draft: Partial<MemberDraft>; touched: Partial<Touched> }

/** The form's fields: an admin's edit marks the field touched, so it stops following the saved value. */
const memberFormReducer = (state: MemberFormFields, action: MemberFormAction): MemberFormFields => {
  switch (action.type) {
    case 'follow':
      return { ...state, draft: { ...state.draft, ...action.saved } }
    case 'edit':
      return { draft: { ...state.draft, ...action.draft }, touched: { ...state.touched, ...action.touched } }
  }
}

/** Whether two id lists hold the same ids, in any order. */
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))

/**
 * The edit form of a member: their name, their own admin grant and their local groups, held as a
 * draft and applied together on Save. Until the admin edits a field it follows the saved value,
 * so a refresh that brings in another admin's change shows it; Save sends only what was changed.
 * Group changes are diffed against the groups the edit started from, so another admin's concurrent
 * add or remove is left alone rather than undone.
 */
export const useMemberFormState = (
  member: AdminMember,
  selfId: string | null,
  { onDirtyChange, onSaved }: { onDirtyChange: (dirty: boolean) => void; onSaved: () => void },
) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const mounted = useIsMounted()
  const saved: MemberDraft = {
    name: member.name,
    isAdmin: isAdmin(member),
    groupIds: member.groups.map((group) => group.id),
  }
  const [state, dispatch] = useReducer(memberFormReducer, undefined, () => ({
    draft: saved,
    touched: { name: false, isAdmin: false, groupIds: null },
  }))
  const { draft, touched } = state
  const followed = {
    ...(!touched.name && draft.name !== saved.name && { name: saved.name }),
    ...(!touched.isAdmin && draft.isAdmin !== saved.isAdmin && { isAdmin: saved.isAdmin }),
    ...(!touched.groupIds && !sameIds(draft.groupIds, saved.groupIds) && { groupIds: saved.groupIds }),
  }
  if (Object.keys(followed).length > 0) {
    dispatch({ type: 'follow', saved: followed })
  }

  /** Every local group, following the cursor to the last page. */
  const fetchAllGroups = async (cursor?: string): Promise<LocalGroup[]> => {
    const page = await api.groups.list({ cursor, limit: adminPageMaxSize })
    return page.nextCursor ? [...page.items, ...(await fetchAllGroups(page.nextCursor))] : page.items
  }
  const groups = useQuery({
    queryKey: adminQueryKeys.groups.listAll(),
    // The picker filters every group locally, so it loads every page.
    queryFn: () => fetchAllGroups(),
  })

  const name = draft.name.trim()
  const nameChanged = name !== saved.name
  const grantsAdmin = draft.isAdmin && !saved.isAdmin
  const revokesAdmin = saved.isAdmin && !draft.isAdmin
  /** The groups the edit started from. */
  const baseline = touched.groupIds ?? saved.groupIds
  const groupChanges = (groupIds: string[], base: string[]) => ({
    joined: groupIds.filter((id) => !base.includes(id) && !saved.groupIds.includes(id)),
    left: base.filter((id) => !groupIds.includes(id) && saved.groupIds.includes(id)),
  })
  const { joined: joinedGroupIds, left: leftGroupIds } = groupChanges(draft.groupIds, baseline)
  const isDirty = nameChanged || grantsAdmin || revokesAdmin || joinedGroupIds.length > 0 || leftGroupIds.length > 0

  const apply = (action: MemberFormAction) => {
    const { draft: merged, touched: mergedTouched } = memberFormReducer(state, action)
    const changes = groupChanges(merged.groupIds, mergedTouched.groupIds ?? saved.groupIds)
    dispatch(action)
    onDirtyChange(
      merged.name.trim() !== saved.name ||
        merged.isAdmin !== saved.isAdmin ||
        changes.joined.length > 0 ||
        changes.left.length > 0,
    )
  }
  const update = (next: Partial<MemberDraft>, nextTouched: Partial<Touched>) =>
    apply({ type: 'edit', draft: next, touched: nextTouched })
  const setGroupIds = (ids: string[]) => update({ groupIds: ids }, { groupIds: baseline })

  const save = useMutation({
    mutationFn: async () => {
      // The revoke runs last: it can take admin from an admin editing themselves, so no step runs
      // after it.
      if (nameChanged) {
        await api.members.update(member.userId, { name })
      }
      if (grantsAdmin) {
        await api.members.grantRole(member.userId, adminRole)
      }
      for (const groupId of joinedGroupIds) {
        await api.groups.addMember(groupId, member.userId)
      }
      for (const groupId of leftGroupIds) {
        await api.groups.removeMember(groupId, member.userId)
      }
      if (revokesAdmin) {
        await api.members.revokeRole(member.userId, adminRole)
      }
    },
    // A save that fails halfway has still applied its first steps, so refresh either way.
    onSettled: () =>
      Promise.all(
        [adminQueryKeys.members.all, adminQueryKeys.groups.all, adminQueryKeys.breakGlass].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
    // Only the form that started the save may reselect the member or clear the page's dirty flag:
    // once the admin moved to another form, that would drop its unsaved edits.
    onSuccess: () => {
      if (mounted.current) {
        onDirtyChange(false)
        onSaved()
      }
    },
  })

  // The member's own groups too, so their chips show before the groups load.
  const groupOptions = [
    ...member.groups,
    ...(groups.data ?? []).filter((group) => !member.groups.some((own) => own.id === group.id)),
  ].map((group) => ({ id: group.id, label: group.name }))
  return {
    draft,
    isNameIdpManaged: isNameIdpManaged(member),
    groupOptions,
    groupsError: groups.error,
    // A member can have no name; only a rename has to give one.
    canSave: isDirty && (!nameChanged || name !== '') && !save.isPending,
    /** Whether saving revokes the signed-in admin's own grant, so the form confirms first. */
    isSelfDemoting: member.userId === selfId && revokesAdmin,
    save,
    setName: (value: string) => update({ name: value }, { name: true }),
    setIsAdmin: (value: boolean) => update({ isAdmin: value }, { isAdmin: true }),
    setGroupIds,
  }
}

export type MemberFormState = ReturnType<typeof useMemberFormState>
