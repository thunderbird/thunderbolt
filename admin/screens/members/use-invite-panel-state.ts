/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { adminRole, type Invitation, type InvitationRole } from '@shared/admin-api'
import { AdminApiError } from '../../api/client'
import { listAllGroups } from '../../api/fetch-all-pages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { getInviteRolePickerState } from './member-rules'
import { useAgentAccessPreview, useOpenAgentAccess } from './use-agent-access-preview'

type InviteDraft = { name: string; email: string; role: InvitationRole; groupIds: string[] }

const emptyDraft: InviteDraft = { name: '', email: '', role: 'member', groupIds: [] }

/** Whether the draft holds anything worth a discard prompt. */
const isDirtyDraft = (draft: InviteDraft) =>
  draft.name.trim() !== '' || draft.email.trim() !== '' || draft.role === adminRole || draft.groupIds.length > 0

/**
 * Inviting one address, with the name, role and local groups accepting it grants, and a preview of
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
  const groups = useQuery({ queryKey: adminQueryKeys.groups.listAll(), queryFn: () => listAllGroups(api) })
  const selectedGroups = (groups.data ?? []).filter((group) => draft.groupIds.includes(group.id))
  const openAccess = useOpenAgentAccess()
  const agents = useAgentAccessPreview(openAccess, selectedGroups)

  const invite = useMutation({
    mutationFn: (idpOverride: boolean) =>
      api.invitations.create({
        email: draft.email.trim(),
        ...(draft.name.trim() && { name: draft.name.trim() }),
        ...(draft.role === adminRole && { role: adminRole }),
        ...(draft.groupIds.length > 0 && { groupIds: draft.groupIds }),
        ...(idpOverride && { idpOverride }),
      }),
    onSuccess: async (invitation) => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.invitations.all })
      onInvited(invitation)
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
    /** Admin, locked, while a chosen group maps to it, naming the group, as the edit form shows it. */
    rolePicker: getInviteRolePickerState(draft, groups.data),
    setRole: (role: InvitationRole) => update({ role }),
    setGroupIds: (groupIds: string[]) => update({ groupIds }),
    groupOptions: (groups.data ?? []).map((group) => ({ id: group.id, label: group.name })),
    groupsError: groups.error,
    agents,
    invite: () => invite.mutate(false),
    inviteAnyway: () => invite.mutate(true),
    isPending: invite.isPending,
    claimedByIdp,
    error: claimedByIdp ? null : invite.error,
  }
}
