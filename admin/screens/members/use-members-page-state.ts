/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useReducer, useRef } from 'react'
import {
  adminPageSize,
  type AdminMember,
  type AdminMemberWithWarning,
  type Invitation,
  type LinkReview,
  type ListInvitationsQuery,
  type WaitlistRequest,
} from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'
import { useConnections } from '../../api/use-connections'
import { hasBreakGlassWarning } from '../../components/break-glass-banner'
import { useAuth } from '@/contexts'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { invitationEditId, parseInvitationEditId } from './invitation-rules'
import { linkReviewEditId, parseLinkReviewEditId } from './link-review-rules'
import {
  chainSegments,
  type ListSegment,
  invitationRows,
  memberRows,
  reviewRows,
  waitlistRows,
  withoutIds,
  type MemberRowKind,
} from './member-list-rows'
import { parseWaitlistEditId } from './waitlist-rules'
import { useLinkReviewDecision, type LinkReviewDecision } from './use-link-review-decision'
import type { ConnectionStatusById } from './member-rules'
import { useDebounce } from '@/hooks/use-debounce'
import { searchDebounceMs } from '../../api/search-debounce'

/** One status of invitations, searched with the members. */
const useInvitationList = (query: Pick<ListInvitationsQuery, 'status' | 'expired' | 'q'>, enabled: boolean) => {
  const api = useAdminApi()
  return useCursorList<Invitation>({
    queryKey: adminQueryKeys.invitations.list(query),
    fetchPage: (cursor) => api.invitations.list({ ...query, cursor, limit: adminPageSize }),
    enabled,
  })
}

/** One status of link reviews, searched with the members. */
const useLinkReviewList = (status: 'pending' | 'rejected', q: string | undefined, enabled: boolean) => {
  const api = useAdminApi()
  return useCursorList<LinkReview>({
    queryKey: adminQueryKeys.linkReviews.list({ status, q, limit: adminPageSize }),
    fetchPage: (cursor) => api.linkReviews.list({ status, q, cursor, limit: adminPageSize }),
    enabled,
  })
}

/** One cursor list in the Members chain, with the kind of row it holds. */
type KindSegment = ListSegment & {
  kind: MemberRowKind
  list: { isLoading: boolean; error: unknown; refetch: () => void }
}

type PageUiState = {
  search: string
  /** The link review an approve or reject waits on a confirm for. */
  deciding: { review: LinkReview; decision: LinkReviewDecision } | null
  /** The invitation in review an Apply waits on a confirm for. */
  applying: Invitation | null
  /** The member the block dialog is open for. */
  blocking: AdminMember | null
  /** Which kinds of row the filter shows. */
  kinds: Record<MemberRowKind, boolean>
  /** Whether only members with the admin role are listed, and nothing else. */
  adminsOnly: boolean
  /** The waitlist request the approve dialog is open for. */
  approving: WaitlistRequest | null
  /** Whether the last block or unblock left no admin who signs in without the identity provider. */
  blockWarning: boolean
  /** The invitation just sent, so its panel opens even when the filter or search hides it from the list. */
  invited: Invitation | null
}

type PageUiAction =
  | { type: 'search'; search: string }
  | { type: 'decide'; deciding: PageUiState['deciding'] }
  | { type: 'applyOpened'; invitation: Invitation }
  | { type: 'applyClosed'; invitationId: string }
  | { type: 'block'; blocking: AdminMember | null }
  | { type: 'blockApplied'; warning: boolean }
  | { type: 'toggleKind'; kind: MemberRowKind; on: boolean }
  | { type: 'setAdminsOnly'; on: boolean }
  | { type: 'setApproving'; approving: WaitlistRequest | null }
  | { type: 'invited'; invitation: Invitation }

/** The Members page's UI state: the search, the review being decided and the member being blocked. */
const pageUiReducer = (state: PageUiState, action: PageUiAction): PageUiState => {
  switch (action.type) {
    case 'search':
      return { ...state, search: action.search }
    case 'decide':
      return { ...state, deciding: action.deciding }
    case 'applyOpened':
      return { ...state, applying: action.invitation }
    // Only the confirm still open for that invitation closes: a late answer leaves another one alone.
    case 'applyClosed':
      return state.applying?.id === action.invitationId ? { ...state, applying: null } : state
    case 'block':
      return { ...state, blocking: action.blocking }
    case 'blockApplied':
      return { ...state, blockWarning: action.warning }
    case 'toggleKind':
      return { ...state, kinds: { ...state.kinds, [action.kind]: action.on } }
    case 'setAdminsOnly':
      return { ...state, adminsOnly: action.on }
    case 'setApproving':
      return { ...state, approving: action.approving }
    case 'invited':
      return { ...state, invited: action.invitation }
  }
}

const defaultKinds: Record<MemberRowKind, boolean> = { review: true, invitation: true, member: true, waitlist: false }

/** Only members are listed when admins only is on: no other kind has a role. */
const adminsOnlyKinds: Record<MemberRowKind, boolean> = {
  review: false,
  invitation: false,
  member: true,
  waitlist: false,
}

const initialPageUi: PageUiState = {
  search: '',
  deciding: null,
  applying: null,
  blocking: null,
  blockWarning: false,
  kinds: defaultKinds,
  adminsOnly: false,
  approving: null,
  invited: null,
}

/**
 * Members as one list, searched on the server: first what waits for an admin (pending link reviews,
 * invitations held for review, then live invitations), then the members, then dimmed what's closed (rejected reviews, since
 * approving is how a rejection is undone, then expired and revoked invitations). Also the selected
 * member, invitation (`invite:<id>`), link review (`link:<id>`) or invite form (`new`); the decision
 * on a review; the waitlist requests an admin can approve, shown when the filter switches them on;
 * and whether any admin can sign in without the IdP.
 */
export const useMembersPageState = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const page = useResourcePageState()
  const [ui, dispatch] = useReducer(pageUiReducer, initialPageUi)
  const { deciding, applying, blocking, blockWarning, adminsOnly, approving } = ui
  const kinds = adminsOnly ? adminsOnlyKinds : ui.kinds
  const role = adminsOnly ? 'admin' : undefined
  const q = useDebounce(ui.search.trim(), searchDebounceMs) || undefined

  const list = useCursorList<AdminMember>({
    queryKey: adminQueryKeys.members.list(q, role),
    fetchPage: (cursor) => api.members.list({ q, role, cursor, limit: adminPageSize }),
    enabled: kinds.member,
  })
  const pendingReviews = useLinkReviewList('pending', q, kinds.review)
  const inReviewInvitations = useInvitationList({ status: 'in_review', q }, kinds.invitation)
  const liveInvitations = useInvitationList({ status: 'pending', expired: false, q }, kinds.invitation)
  const rejectedReviews = useLinkReviewList('rejected', q, kinds.review)
  const expiredInvitations = useInvitationList({ status: 'pending', expired: true, q }, kinds.invitation)
  const revokedInvitations = useInvitationList({ status: 'revoked', q }, kinds.invitation)
  const waitlist = useCursorList<WaitlistRequest>({
    queryKey: adminQueryKeys.waitlist.list({ q }),
    fetchPage: (cursor) => api.waitlist.list({ q, cursor, limit: adminPageSize }),
    enabled: kinds.waitlist,
  })
  const activeFilterCount =
    (Object.keys(defaultKinds) as MemberRowKind[]).filter((kind) => ui.kinds[kind] !== defaultKinds[kind]).length +
    (adminsOnly ? 1 : 0)
  const breakGlass = useQuery({ queryKey: adminQueryKeys.breakGlass, queryFn: api.breakGlass.get })
  const noLocalAdmin = breakGlass.data?.allAdminsIdpManaged === true

  const openReviews = withoutIds(pendingReviews.items, rejectedReviews.items)
  const live = withoutIds(liveInvitations.items, expiredInvitations.items, revokedInvitations.items)
  const expired = withoutIds(expiredInvitations.items, revokedInvitations.items)
  const reviews = [...openReviews, ...rejectedReviews.items]
  // A dismissed one leaves review as soon as the revoked list has it; an applied one, once the lists refetch.
  const inReview = withoutIds(inReviewInvitations.items, revokedInvitations.items)
  const invitations = [...inReview, ...live, ...expired, ...revokedInvitations.items]
  // Segments that are off are dropped: a disabled query keeps its cached pages.
  const allSegments: KindSegment[] = [
    { kind: 'review', list: pendingReviews, rows: reviewRows(openReviews) },
    { kind: 'invitation', list: inReviewInvitations, rows: invitationRows(inReview) },
    { kind: 'invitation', list: liveInvitations, rows: invitationRows(live) },
    { kind: 'member', list, rows: memberRows(list.items) },
    { kind: 'review', list: rejectedReviews, rows: reviewRows(rejectedReviews.items) },
    { kind: 'invitation', list: expiredInvitations, rows: invitationRows(expired) },
    { kind: 'invitation', list: revokedInvitations, rows: invitationRows(revokedInvitations.items) },
    { kind: 'waitlist', list: waitlist, rows: waitlistRows(waitlist.items) },
  ]
  const segments = allSegments.filter((segment) => kinds[segment.kind])
  const rows = chainSegments(segments)
  const segmentError = segments.find((segment) => segment.list.error)?.list.error
  const listError = segmentError ?? breakGlass.error

  const selectedInvitationId = parseInvitationEditId(page.selectedId)
  const listedInvitation = kinds.invitation ? invitations.find((item) => item.id === selectedInvitationId) : undefined
  const selectedInvitation =
    selectedInvitationId === null
      ? null
      : (listedInvitation ?? (ui.invited?.id === selectedInvitationId ? ui.invited : null))
  const selectedLinkReviewId = parseLinkReviewEditId(page.selectedId)
  const selectedLinkReview = kinds.review
    ? (reviews.find((review) => review.id === selectedLinkReviewId) ?? null)
    : null
  const selectedWaitlistId = parseWaitlistEditId(page.selectedId)
  const selectedWaitlistRequest = kinds.waitlist
    ? (waitlist.items.find((request) => request.id === selectedWaitlistId) ?? null)
    : null
  const selectedMemberId =
    kinds.member &&
    page.selectedId !== 'new' &&
    selectedInvitationId === null &&
    selectedLinkReviewId === null &&
    selectedWaitlistId === null
      ? page.selectedId
      : null

  const openPanelKind: MemberRowKind | null =
    selectedInvitationId !== null
      ? 'invitation'
      : selectedLinkReviewId !== null
        ? 'review'
        : selectedWaitlistId !== null
          ? 'waitlist'
          : selectedMemberId !== null
            ? 'member'
            : null

  /** True when showing only `nextKinds` would hide a panel with unsaved edits; then it asks first, and the admin switches again after. */
  const hidesDirtyPanel = (nextKinds: Record<MemberRowKind, boolean>) => {
    if (!page.dirty || openPanelKind === null || nextKinds[openPanelKind]) {
      return false
    }
    page.requestSelect(null)
    return true
  }

  /** Delete a member for good; the confirm dialog closes the panel. Only the lists refetch: the detail would 404. */
  const purge = async (userId: string) => {
    const { warning } = await api.members.purge(userId)
    dispatch({ type: 'blockApplied', warning: hasBreakGlassWarning({ warning }) })
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: adminQueryKeys.members.all,
        predicate: (query) => query.queryKey[2] === 'list',
      }),
      // Deleting an admin can leave none who signs in without the identity provider.
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.breakGlass }),
    ])
  }

  /** After an invite, the new invitation opens, as a new skill does after Create. */
  const invited = (invitation: Invitation) => {
    dispatch({ type: 'invited', invitation })
    page.select(invitationEditId(invitation.id))
  }
  /** Revoke the invitation a selection id names; it stays listed, dimmed, at the end. */
  const revokeInvitation = async (editId: string) => {
    await api.invitations.revoke(parseInvitationEditId(editId)!)
    await queryClient.invalidateQueries({ queryKey: adminQueryKeys.invitations.all })
  }

  // Approving or rejecting a review runs from its row and from its panel alike.
  const decision = useLinkReviewDecision({
    onDecided: () => {
      if (deciding && page.selectedId === linkReviewEditId(deciding.review.id)) {
        page.select(null)
      }
      dispatch({ type: 'decide', deciding: null })
    },
  })

  // The selection now, not at the click: the admin may open another row while an apply is in flight.
  const selectedIdRef = useRef(page.selectedId)
  selectedIdRef.current = page.selectedId

  // Applying an invitation in review grants its groups, so the member and the agents refetch. On
  // success its confirm closes, and its panel too unless the admin has opened another row since.
  const apply = useMutation({
    mutationFn: (invitationId: string) => api.invitations.apply(invitationId),
    onSuccess: (_applied, invitationId) => {
      if (selectedIdRef.current === invitationEditId(invitationId)) {
        page.select(null)
      }
      dispatch({ type: 'applyClosed', invitationId })
    },
    onSettled: () =>
      Promise.all(
        [
          adminQueryKeys.invitations.all,
          adminQueryKeys.members.all,
          adminQueryKeys.groups.all,
          adminQueryKeys.orgGrants.all,
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      ),
  })
  const confirmApply = (invitation: Invitation) => apply.mutate(invitation.id)

  const refreshWaitlistAndAudit = async () => {
    await Promise.all(
      [adminQueryKeys.waitlist.all, adminQueryKeys.auditEvents.all].map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    )
  }
  // Approving a request runs from its row and from its panel alike.
  const approve = useMutation({
    mutationFn: (requestId: string) => api.waitlist.approve(requestId),
    onSuccess: async (_approved, requestId) => {
      await refreshWaitlistAndAudit()
      if (selectedWaitlistId === requestId) {
        page.select(null)
      }
      dispatch({ type: 'setApproving', approving: null })
    },
    // It may be gone, or approved though its email failed: show the list and the audit log as they are now.
    onError: refreshWaitlistAndAudit,
  })

  /** Remove a waitlist request; the list refetches without it. */
  const removeWaitlistRequest = async (requestId: string) => {
    try {
      await api.waitlist.remove(requestId)
    } finally {
      // It may be gone or no longer waiting: show the list and the audit log as they are now.
      await refreshWaitlistAndAudit()
    }
  }

  // Blocking and unblocking run from a member's row and from their panel alike.
  const selfId = useAuth().useSession().data?.user.id ?? null
  const connections = useConnections()
  const connectionStatusById: ConnectionStatusById = new Map(
    (connections.data ?? []).map((connection) => [connection.id, connection.status]),
  )
  const applied = async ({ warning, ...updated }: AdminMemberWithWarning) => {
    queryClient.setQueryData<AdminMember>(adminQueryKeys.members.detail(updated.userId), updated)
    dispatch({ type: 'blockApplied', warning: hasBreakGlassWarning({ warning }) })
    // A blocked member may use no agent.
    await Promise.all(
      [
        adminQueryKeys.members.all,
        adminQueryKeys.groups.all,
        adminQueryKeys.breakGlass,
        adminQueryKeys.orgGrants.all,
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    )
  }
  const block = useMutation({
    mutationFn: ({ userId, reason }: { userId: string; reason: string }) =>
      api.members.block(userId, reason ? { reason } : {}),
    onSuccess: applied,
  })
  const unblock = useMutation({ mutationFn: (userId: string) => api.members.unblock(userId), onSuccess: applied })

  return {
    page,
    /** The members alone, as far as they've loaded. */
    list,
    rows,
    // The skeleton shows only until some kind has rows, so switching a kind on doesn't blank the list.
    isLoading: rows.rows.length === 0 && segments.some((segment) => segment.list.isLoading),
    invitations,
    isSearching: q !== undefined,
    kinds,
    activeFilterCount,
    isFiltered: activeFilterCount > 0,
    adminsOnly,
    setAdminsOnly: (on: boolean) => {
      if (hidesDirtyPanel(on ? adminsOnlyKinds : ui.kinds)) {
        return
      }
      dispatch({ type: 'setAdminsOnly', on })
    },
    toggleKind: (kind: MemberRowKind, on: boolean) => {
      if (hidesDirtyPanel({ ...ui.kinds, [kind]: on })) {
        return
      }
      dispatch({ type: 'toggleKind', kind, on })
    },
    approving,
    startApproving: (request: WaitlistRequest) => {
      approve.reset()
      dispatch({ type: 'setApproving', approving: request })
    },
    cancelApproving: () => dispatch({ type: 'setApproving', approving: null }),
    approve,
    removeWaitlistRequest,
    /** The address of a loaded waitlist request, for the remove confirm. */
    waitlistEmail: (requestId: string | null) =>
      waitlist.items.find((request) => request.id === requestId)?.email ?? '',
    selectedWaitlistRequest,
    listError,
    /** The error of a shown kind's list, apart from the break-glass read. */
    segmentError,
    /** Reads every shown kind's list again, and the break-glass read if it failed, for the error state's Try again. */
    refetchLists: () => {
      segments.forEach((segment) => segment.list.refetch())
      if (breakGlass.error) {
        breakGlass.refetch()
      }
    },
    selectedMemberId,
    selectedInvitation,
    selectedLinkReview,
    deciding,
    decide: (review: LinkReview, choice: LinkReviewDecision) => {
      decision.reset()
      dispatch({ type: 'decide', deciding: { review, decision: choice } })
    },
    cancelDecision: () => dispatch({ type: 'decide', deciding: null }),
    decision,
    applying,
    startApplying: (invitation: Invitation) => {
      apply.reset()
      dispatch({ type: 'applyOpened', invitation })
    },
    cancelApplying: (invitation: Invitation) => dispatch({ type: 'applyClosed', invitationId: invitation.id }),
    apply,
    confirmApply,
    noLocalAdmin: noLocalAdmin || blockWarning,
    selfId,
    connectionStatusById,
    blocking,
    startBlocking: (member: AdminMember) => dispatch({ type: 'block', blocking: member }),
    stopBlocking: () => dispatch({ type: 'block', blocking: null }),
    block,
    unblock,
    setSearch: (search: string) => dispatch({ type: 'search', search }),
    purge,
    /** A member as the list or their open panel last read them. */
    findMember: (userId: string) =>
      list.items.find((member) => member.userId === userId) ??
      queryClient.getQueryData<AdminMember>(adminQueryKeys.members.detail(userId)),
    invited,
    revokeInvitation,
  }
}
