/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useReducer } from 'react'
import { adminPageMaxSize, adminRole, type AdminMember, type AdminGroup } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useIsMounted } from '../../api/use-is-mounted'
import { isAdmin, isEmailIdpManaged, isNameIdpManaged } from './member-rules'

type MemberDraft = { name: string; email: string; isAdmin: boolean; groupIds: string[] }

/** Which fields the admin has edited. For the groups, the ids they started editing from. */
type Touched = { name: boolean; email: boolean; isAdmin: boolean; groupIds: string[] | null }

type MemberFormFields = {
  draft: MemberDraft
  touched: Touched
  /** A group the member was in when the edit started, whose removal waits for a confirm. */
  pendingRemoval: string | null
}

type MemberFormAction =
  | { type: 'follow'; saved: Partial<MemberDraft> }
  | { type: 'edit'; draft: Partial<MemberDraft>; touched: Partial<Touched> }
  | { type: 'removalRequested'; groupId: string }
  | { type: 'removalCancelled' }
  /** `baseline` is the groups the edit started from, kept as touched like any group edit. */
  | { type: 'removalConfirmed'; baseline: string[] }

/** The form's fields: an admin's edit marks the field touched, so it stops following the saved value. */
const memberFormReducer = (state: MemberFormFields, action: MemberFormAction): MemberFormFields => {
  switch (action.type) {
    case 'follow':
      return { ...state, draft: { ...state.draft, ...action.saved } }
    case 'edit':
      return { ...state, draft: { ...state.draft, ...action.draft }, touched: { ...state.touched, ...action.touched } }
    case 'removalRequested':
      return { ...state, pendingRemoval: action.groupId }
    case 'removalCancelled':
      return { ...state, pendingRemoval: null }
    case 'removalConfirmed':
      return {
        draft: { ...state.draft, groupIds: state.draft.groupIds.filter((id) => id !== state.pendingRemoval) },
        touched: { ...state.touched, groupIds: action.baseline },
        pendingRemoval: null,
      }
  }
}

/** Whether two id lists hold the same ids, in any order. */
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))

/**
 * The edit form of a member: their name and email, their own admin grant and their local groups, held as a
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
  // Only the org's own groups are edited here: a synced group's members are its IdP's to change.
  const localGroups = member.groups.filter((group) => group.source.kind === 'local')
  const syncedGroups = member.groups.filter((group) => group.source.kind === 'scim')
  const saved: MemberDraft = {
    name: member.name,
    email: member.email,
    isAdmin: isAdmin(member),
    groupIds: localGroups.map((group) => group.id),
  }
  const [state, dispatch] = useReducer(memberFormReducer, undefined, () => ({
    draft: saved,
    touched: { name: false, email: false, isAdmin: false, groupIds: null },
    pendingRemoval: null,
  }))
  const { draft, touched } = state
  const followed = {
    ...(!touched.name && draft.name !== saved.name && { name: saved.name }),
    ...(!touched.email && draft.email !== saved.email && { email: saved.email }),
    ...(!touched.isAdmin && draft.isAdmin !== saved.isAdmin && { isAdmin: saved.isAdmin }),
    ...(!touched.groupIds && !sameIds(draft.groupIds, saved.groupIds) && { groupIds: saved.groupIds }),
  }
  if (Object.keys(followed).length > 0) {
    dispatch({ type: 'follow', saved: followed })
  }

  /** Every local group, following the cursor to the last page. */
  const fetchAllGroups = async (cursor?: string): Promise<AdminGroup[]> => {
    const page = await api.groups.list({ source: 'local', cursor, limit: adminPageMaxSize })
    return page.nextCursor ? [...page.items, ...(await fetchAllGroups(page.nextCursor))] : page.items
  }
  const groups = useQuery({
    queryKey: adminQueryKeys.groups.listAll(),
    // The picker filters every group locally, so it loads every page.
    queryFn: () => fetchAllGroups(),
  })

  const name = draft.name.trim()
  const nameChanged = name !== saved.name
  const email = draft.email.trim()
  const emailChanged = email.toLowerCase() !== saved.email.toLowerCase()
  const grantsAdmin = draft.isAdmin && !saved.isAdmin
  const revokesAdmin = saved.isAdmin && !draft.isAdmin
  /** The groups the edit started from: a removal from one of these asks first. */
  const baseline = touched.groupIds ?? saved.groupIds
  const groupChanges = (groupIds: string[], base: string[]) => ({
    joined: groupIds.filter((id) => !base.includes(id) && !saved.groupIds.includes(id)),
    left: base.filter((id) => !groupIds.includes(id) && saved.groupIds.includes(id)),
  })
  const { joined: joinedGroupIds, left: leftGroupIds } = groupChanges(draft.groupIds, baseline)
  const isDirty =
    nameChanged || emailChanged || grantsAdmin || revokesAdmin || joinedGroupIds.length > 0 || leftGroupIds.length > 0

  // A refetch that took the member out of the group leaves nothing to confirm.
  if (state.pendingRemoval && !draft.groupIds.includes(state.pendingRemoval)) {
    dispatch({ type: 'removalCancelled' })
  }

  const apply = (action: MemberFormAction) => {
    const { draft: merged, touched: mergedTouched } = memberFormReducer(state, action)
    const changes = groupChanges(merged.groupIds, mergedTouched.groupIds ?? saved.groupIds)
    dispatch(action)
    onDirtyChange(
      merged.name.trim() !== saved.name ||
        merged.email.trim().toLowerCase() !== saved.email.toLowerCase() ||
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
      if (nameChanged || emailChanged) {
        await api.members.update(member.userId, {
          ...(nameChanged && { name }),
          ...(emailChanged && { email }),
        })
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

  // The member's own groups too, so their rows show before the groups load.
  const groupOptions = [
    ...localGroups,
    ...(groups.data ?? []).filter((group) => !localGroups.some((own) => own.id === group.id)),
  ]
  const pendingGroup = groupOptions.find((group) => group.id === state.pendingRemoval)
  return {
    draft,
    isNameIdpManaged: isNameIdpManaged(member),
    isEmailIdpManaged: isEmailIdpManaged(member),
    /** The local groups the member isn't in, for the picker. */
    groupCandidates: groupOptions.filter((group) => !draft.groupIds.includes(group.id)),
    /** The member's groups as they will be once saved: the local ones in the draft, then the synced ones. */
    listedGroups: [...draft.groupIds.flatMap((id) => groupOptions.filter((group) => group.id === id)), ...syncedGroups],
    groupsError: groups.error,
    isLoadingGroups: groups.isLoading,
    // A member can have no name; only a rename has to give one.
    canSave: isDirty && (!nameChanged || name !== '') && (!emailChanged || email !== '') && !save.isPending,
    /** Whether saving revokes the signed-in admin's own grant, so the form confirms first. */
    isSelfDemoting: member.userId === selfId && revokesAdmin,
    save,
    setName: (value: string) => update({ name: value }, { name: true }),
    setEmail: (value: string) => update({ email: value }, { email: true }),
    setIsAdmin: (value: boolean) => update({ isAdmin: value }, { isAdmin: true }),
    addGroup: (groupId: string) => setGroupIds([...draft.groupIds, groupId]),
    /**
     * Take a group picked in this edit off at once. A group the member was in when the edit started
     * only comes off once the admin confirms it. Either way the change applies on Save.
     */
    removeGroup: (groupId: string) => {
      if (baseline.includes(groupId)) {
        dispatch({ type: 'removalRequested', groupId })
        return
      }
      setGroupIds(draft.groupIds.filter((id) => id !== groupId))
    },
    /** The removal waiting for a confirm: who leaves which group. */
    pendingRemoval: pendingGroup ? { person: member.name || member.email, group: pendingGroup.name } : null,
    confirmRemoval: () => apply({ type: 'removalConfirmed', baseline }),
    cancelRemoval: () => dispatch({ type: 'removalCancelled' }),
  }
}

export type MemberFormState = ReturnType<typeof useMemberFormState>
