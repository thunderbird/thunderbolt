/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { Invitation } from '@shared/admin-api'
import { AdminApiError } from '../../api/client'
import { listAllGroups } from '../../api/fetch-all-pages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useIsMounted } from '../../api/use-is-mounted'
import { useAgentAccessPreview } from './use-agent-access-preview'

type InviteDraft = { name: string; email: string; groupIds: string[] }

const emptyDraft: InviteDraft = { name: '', email: '', groupIds: [] }

/** Someone new reaches no registered agent before a group grants one. */
const noAgentAccess = { data: [], error: null }

/** Whether the draft holds anything worth a discard prompt. */
const isDirtyDraft = (draft: InviteDraft) =>
  draft.name.trim() !== '' || draft.email.trim() !== '' || draft.groupIds.length > 0

/**
 * Inviting one address, with the name and local groups accepting it grants, and a preview of
 * the agents those groups reach. An address on a domain an identity provider claims is refused; the
 * admin can then invite it anyway, which the backend records in the audit log.
 */
export const useInvitePanelState = ({
  onInvited,
  onDirtyChange,
}: {
  onInvited: (invitation: Invitation) => void
  onDirtyChange: (dirty: boolean) => void
}) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState(emptyDraft)
  const mounted = useIsMounted()
  const groups = useQuery({ queryKey: adminQueryKeys.groups.listAll(), queryFn: () => listAllGroups(api) })
  const selectedGroups = (groups.data ?? []).filter((group) => draft.groupIds.includes(group.id))
  const agents = useAgentAccessPreview(noAgentAccess, selectedGroups)

  const invite = useMutation({
    mutationFn: (idpOverride: boolean) =>
      api.invitations.create({
        email: draft.email.trim(),
        ...(draft.name.trim() && { name: draft.name.trim() }),
        ...(draft.groupIds.length > 0 && { groupIds: draft.groupIds }),
        ...(idpOverride && { idpOverride }),
      }),
    onSuccess: async (invitation) => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.invitations.all })
      if (mounted.current) {
        onInvited(invitation)
      }
    },
  })
  const claimedByIdp = invite.error instanceof AdminApiError && invite.error.code === 'DOMAIN_CLAIMED_BY_IDP'

  const update = (next: Partial<InviteDraft>) => {
    const merged = { ...draft, ...next }
    setDraft(merged)
    onDirtyChange(isDirtyDraft(merged))
  }

  return {
    draft,
    setName: (name: string) => update({ name }),
    /** A new address drops the last refusal, so an override is only ever offered for the address it was refused for. */
    setEmail: (email: string) => {
      update({ email })
      invite.reset()
    },
    addGroup: (groupId: string) => update({ groupIds: [...draft.groupIds, groupId] }),
    removeGroup: (groupId: string) => update({ groupIds: draft.groupIds.filter((id) => id !== groupId) }),
    groupCandidates: (groups.data ?? []).filter((group) => !draft.groupIds.includes(group.id)),
    selectedGroups,
    isLoadingGroups: groups.isPending,
    groupsError: groups.error,
    agents,
    invite: () => invite.mutate(false),
    inviteAnyway: () => invite.mutate(true),
    isPending: invite.isPending,
    claimedByIdp,
    error: claimedByIdp ? null : invite.error,
  }
}
