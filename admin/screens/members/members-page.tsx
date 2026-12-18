/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Plus, UserRound } from 'lucide-react'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { SettingsSelectableRow } from '@/components/settings/settings-list'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { useFormatters } from '@/i18n/use-formatters'
import type { AdminMember, Invitation, LinkReview, WaitlistRequest } from '@shared/admin-api'
import { AdminPage } from '../../components/admin-page'
import { BreakGlassBanner } from '../../components/break-glass-banner'
import { InlineError } from '../../components/inline-error'
import { itemContextMenuItems } from '../../components/item-actions'
import { ListErrorState } from '../../components/list-error-state'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import { ApproveWaitlistDialog } from './approve-waitlist-dialog'
import { BlockMemberDialog } from './block-member-dialog'
import { InvitationApplyDialog } from './invitation-apply-dialog'
import { InvitationJoined } from './invitation-joined'
import { InvitationPanel } from './invitation-panel'
import { invitationEditId, isExpiredInvitation, parseInvitationEditId } from './invitation-rules'
import { InvitePanel } from './invite-panel'
import { LinkReviewConfirmDialog } from './link-review-confirm-dialog'
import { LinkReviewPanel } from './link-review-panel'
import { linkReviewEditId } from './link-review-rules'
import { invitationActions, linkReviewActions, memberActions, waitlistActions } from './member-actions'
import { InvitationBadge, LinkReviewBadge, MemberBadges, WaitlistBadge } from './member-badges'
import type { MemberListRow } from './member-list-rows'
import { MemberPanel } from './member-panel'
import { MembersFiltersButton } from './members-filters'
import { UsageQueryError } from '../usage/usage-query-error'
import { highestGroupLimit, UsageLimitControl, useUsageLimits } from '../usage-limits'
import { useMembersPageState } from './use-members-page-state'
import { parseWaitlistEditId, waitlistEditId } from './waitlist-rules'
import { WaitlistRequestPanel } from './waitlist-request-panel'

/** When an invitation's link expires, or when it was sent once revoked. */
const InvitationDate = ({ invitation }: { invitation: Invitation }) => {
  const formatters = useFormatters()
  if (invitation.status === 'revoked') {
    const invitedOn = formatters.date(invitation.createdAt)
    return <Trans>Invited {invitedOn}</Trans>
  }
  const expiresOn = formatters.date(invitation.expiresAt)
  return isExpiredInvitation(invitation) ? <Trans>Expired {expiresOn}</Trans> : <Trans>Expires {expiresOn}</Trans>
}

/**
 * What an invitation's row says under its title: who joined and how while it waits in review;
 * otherwise the address when a name is the title, then the date.
 */
const InvitationSubtitle = ({ invitation }: { invitation: Invitation }) => {
  const { email } = invitation
  if (invitation.status === 'in_review' && invitation.joined) {
    return <InvitationJoined joined={invitation.joined} />
  }
  return invitation.name ? (
    <Trans>
      {email} · <InvitationDate invitation={invitation} />
    </Trans>
  ) : (
    <InvitationDate invitation={invitation} />
  )
}

/**
 * Members as one list: the link reviews and invitations waiting for an admin first, then the members,
 * then the rejected reviews and the expired and revoked invitations, dimmed. A badge says what each is.
 * The Filters button switches kinds on and off; the waitlist's pending requests, which an admin can
 * approve from a row or its panel, are off until switched on.
 */
export const MembersPage = () => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const state = useMembersPageState()
  const loadedMemberIds = state.list.items.map((member) => member.userId)
  const { limits, error: limitsError, retry: retryLimits } = useUsageLimits(loadedMemberIds)
  const { page, rows, invitations, applying } = state
  /** A row is highlighted while its view is open, not its edit form, as in Skills. */
  const isOpen = (id: string) => page.selectedId === id && !page.isEditing

  // The confirm names what it removes: an invitation's address, or the member.
  const removingInvitationId = parseInvitationEditId(page.removeId)
  const removingInvitation = invitations.find((item) => item.id === removingInvitationId)
  const removingWaitlistId = parseWaitlistEditId(page.removeId)
  const removingWaitlistEmail = state.waitlistEmail(removingWaitlistId)
  const removingMember = page.removeId ? state.findMember(page.removeId) : undefined
  const removingLabel = () => {
    if (removingInvitationId !== null) {
      return removingInvitation?.email ?? ''
    }
    if (removingWaitlistId !== null) {
      return removingWaitlistEmail
    }
    return removingMember ? removingMember.name || removingMember.email : ''
  }
  const removingName = removingLabel()

  /**
   * The one remove confirm, worded for what it removes: dismissing an invitation in review, revoking
   * a pending one, removing a waitlist request, or deleting a member. A dismissed or revoked
   * invitation stays listed, dimmed.
   */
  const removeConfirm = () => {
    if (removingInvitation?.status === 'in_review') {
      return {
        title: t`Dismiss the invitation to ${removingName}?`,
        description: t`Its name and groups never apply. The person who joined stays a member.`,
        confirmLabel: t`Dismiss invitation`,
        closesPanel: false,
        onConfirm: state.revokeInvitation,
      }
    }
    if (removingInvitationId !== null) {
      return {
        title: t`Revoke the invitation to ${removingName}?`,
        description: t`Its link stops working.`,
        confirmLabel: t`Revoke invitation`,
        closesPanel: false,
        onConfirm: state.revokeInvitation,
      }
    }
    if (removingWaitlistId !== null) {
      return {
        title: t`Remove ${removingName} from the waitlist?`,
        description: t`They can join the waitlist again by requesting to sign in. An invitation still lets them in.`,
        confirmLabel: t`Remove`,
        onConfirm: () => state.removeWaitlistRequest(removingWaitlistId),
      }
    }
    return {
      title: t`Delete ${removingName} permanently?`,
      description: t`Their account and all their data are deleted. This can't be undone.`,
      confirmLabel: t`Delete member`,
      onConfirm: state.purge,
    }
  }

  /** A member's actions, the same in their row's right-click menu and their panel's ⋯ menu. */
  const actionsOf = (member: AdminMember) =>
    memberActions(member, {
      page,
      selfId: state.selfId,
      connectionStatusById: state.connectionStatusById,
      onBlock: state.startBlocking,
      onUnblock: (unblocked) => state.unblock.mutate(unblocked.userId),
    })
  const reviewActionsOf = (review: LinkReview) =>
    linkReviewActions(review, { selfId: state.selfId, onDecide: (choice) => state.decide(review, choice) })

  const waitlistActionsOf = (request: WaitlistRequest) =>
    waitlistActions(request, { page, onApprove: state.startApproving })

  const panel = () => {
    if (page.selectedId === 'new') {
      return (
        <InvitePanel onClose={page.close} onInvited={state.invited} onDirtyChange={(dirty) => page.patch({ dirty })} />
      )
    }
    if (state.selectedInvitation) {
      return (
        <InvitationPanel
          key={state.selectedInvitation.id}
          invitation={state.selectedInvitation}
          onClose={page.close}
          actions={invitationActions(state.selectedInvitation, page, state.startApplying)}
        />
      )
    }
    if (state.selectedLinkReview) {
      return (
        <LinkReviewPanel
          key={state.selectedLinkReview.id}
          review={state.selectedLinkReview}
          isOwnAccount={state.selectedLinkReview.candidateUserId === state.selfId}
          actions={reviewActionsOf(state.selectedLinkReview)}
          onClose={page.close}
        />
      )
    }
    if (state.selectedWaitlistRequest) {
      return (
        <WaitlistRequestPanel
          key={state.selectedWaitlistRequest.id}
          request={state.selectedWaitlistRequest}
          actions={waitlistActionsOf(state.selectedWaitlistRequest)}
          onClose={page.close}
        />
      )
    }
    if (state.selectedMemberId) {
      return (
        // A fresh draft each time the form opens.
        <MemberPanel
          key={`${state.selectedMemberId}:${page.isEditing}`}
          userId={state.selectedMemberId}
          isEditing={page.isEditing}
          actions={actionsOf}
          onCancelEdit={page.cancelEdit}
          onSaved={() => page.select(state.selectedMemberId)}
          onClose={page.close}
          onDirtyChange={(dirty) => page.patch({ dirty })}
        />
      )
    }
    return null
  }

  const memberRow = (member: AdminMember) => (
    <SettingsSelectableRow
      ariaLabel={t`Open ${member.name || member.email}`}
      isSelected={isOpen(member.userId)}
      isDimmed={member.blocked !== null}
      onSelect={() => page.requestSelect(member.userId)}
      contextMenuItems={itemContextMenuItems(actionsOf(member))}
      title={member.name || member.email}
      subtitle={member.name ? member.email : undefined}
      trailingIcon={<MemberBadges member={member} />}
      trailing={
        limits &&
        limits.memberCents(member.userId) !== undefined && (
          <UsageLimitControl
            target={{ kind: 'member', userId: member.userId }}
            name={member.name || member.email}
            ownCents={limits.memberCents(member.userId) ?? null}
            // As enforcement counts them: a member without access has no groups that apply.
            groupLimit={member.access.allowed ? highestGroupLimit(member.groups, limits.groupCents) : null}
          />
        )
      }
    />
  )

  const reviewRow = (review: LinkReview) => {
    const editId = linkReviewEditId(review.id)
    const connection = review.connection.name
    const lastSeen = formatters.relativeTime(review.lastSeenAt)
    return (
      <SettingsSelectableRow
        // Not "Open {email}": the account it would link to is usually a member with the same email.
        ariaLabel={t`Open link review for ${review.incomingEmail}`}
        isSelected={isOpen(editId)}
        isDimmed={review.status === 'rejected'}
        onSelect={() => page.requestSelect(editId)}
        contextMenuItems={itemContextMenuItems(reviewActionsOf(review))}
        title={review.incomingEmail}
        subtitle={t`${connection} · ${lastSeen}`}
        trailingIcon={<LinkReviewBadge review={review} />}
      />
    )
  }

  const invitationRow = (invitation: Invitation) => {
    const editId = invitationEditId(invitation.id)
    const title = invitation.name || invitation.email
    return (
      <SettingsSelectableRow
        ariaLabel={t`Open ${title}`}
        isSelected={isOpen(editId)}
        isDimmed={invitation.status === 'revoked' || isExpiredInvitation(invitation)}
        onSelect={() => page.requestSelect(editId)}
        contextMenuItems={itemContextMenuItems(invitationActions(invitation, page, state.startApplying))}
        title={title}
        subtitle={<InvitationSubtitle invitation={invitation} />}
        trailingIcon={<InvitationBadge invitation={invitation} />}
      />
    )
  }

  const waitlistRow = (request: WaitlistRequest) => {
    const editId = waitlistEditId(request.id)
    const askedOn = formatters.date(request.createdAt)
    return (
      <SettingsSelectableRow
        ariaLabel={t`Open waitlist request for ${request.email}`}
        isSelected={isOpen(editId)}
        onSelect={() => page.requestSelect(editId)}
        contextMenuItems={itemContextMenuItems(waitlistActionsOf(request))}
        title={request.email}
        subtitle={<Trans comment="When a waitlist request was made, as a date">Asked {askedOn}</Trans>}
        trailingIcon={<WaitlistBadge />}
      />
    )
  }

  const listRow = (row: MemberListRow) => {
    switch (row.kind) {
      case 'review':
        return reviewRow(row.review)
      case 'invitation':
        return invitationRow(row.invitation)
      case 'member':
        return memberRow(row.member)
      case 'waitlist':
        return waitlistRow(row.request)
    }
  }

  const isNarrowed = state.isSearching || state.isFiltered
  // Nothing to show and the segment's list failed: the error state replaces the list.
  const loadError = rows.rows.length === 0 ? state.segmentError : undefined
  // A failed empty list shows as the list's error state, so only the unblock error stays inline.
  const inlineError = loadError ? state.unblock.error : (state.listError ?? state.unblock.error)
  // One failure, one Try again: the list's error state also re-reads the limits when they failed too.
  const retryLists = () => {
    state.refetchLists()
    if (limitsError) {
      retryLimits()
    }
  }

  const body = () => {
    if (state.isLoading) {
      return <ListSkeleton />
    }
    if (loadError) {
      return <ListErrorState error={loadError} onRetry={retryLists} />
    }
    if (rows.rows.length === 0) {
      return isNarrowed ? (
        <SettingsNoResults>
          <Trans>No matching members.</Trans>
        </SettingsNoResults>
      ) : (
        <EmptyState
          icon={UserRound}
          title={t`No members yet`}
          action={
            <Button size="sm" variant="outline" onClick={() => page.requestSelect('new')}>
              <Plus />
              <Trans>Invite your first member</Trans>
            </Button>
          }
        />
      )
    }
    return (
      <>
        <ul className="flex flex-col gap-4">
          {rows.rows.map((row) => (
            <li key={row.key}>{listRow(row)}</li>
          ))}
        </ul>
        <LoadMoreFooter hasMore={rows.hasMore} isLoading={rows.isLoadingMore} onLoadMore={rows.loadMore} />
      </>
    )
  }

  return (
    <>
      <AdminPage
        title={t`Members`}
        search={{ placeholder: t`Search members`, onSearch: state.setSearch }}
        isEmpty={!state.isLoading && !isNarrowed && !loadError && rows.rows.length === 0}
        action={
          <>
            <MembersFiltersButton
              kinds={state.kinds}
              adminsOnly={state.adminsOnly}
              onAdminsOnlyChange={state.setAdminsOnly}
              activeCount={state.activeFilterCount}
              onToggle={state.toggleKind}
            />
            <PageCreateAction label={t`Invite Member`} onClick={() => page.requestSelect('new')} />
          </>
        }
        onClose={page.close}
        panel={panel()}
      >
        {state.noLocalAdmin && <BreakGlassBanner />}
        <InlineError error={inlineError} />
        {limitsError && !loadError && <UsageQueryError error={limitsError} onRetry={retryLimits} />}
        {body()}
      </AdminPage>
      {state.blocking && <BlockMemberDialog member={state.blocking} block={state.block} onClose={state.stopBlocking} />}
      {applying && (
        <InvitationApplyDialog
          invitation={applying}
          isPending={state.apply.isPending}
          error={state.apply.error}
          onConfirm={() => state.confirmApply(applying)}
          onCancel={() => state.cancelApplying(applying)}
        />
      )}
      {state.deciding && (
        <LinkReviewConfirmDialog
          review={state.deciding.review}
          decision={state.deciding.decision}
          isPending={state.decision.isPending}
          error={state.decision.error}
          onConfirm={(choice) => state.decision.mutate({ reviewId: state.deciding!.review.id, decision: choice })}
          onCancel={state.cancelDecision}
        />
      )}
      {state.approving && (
        <ApproveWaitlistDialog
          request={state.approving}
          isPending={state.approve.isPending}
          error={state.approve.error}
          onConfirm={(request) => state.approve.mutate(request.id)}
          onCancel={state.cancelApproving}
        />
      )}
      <ResourcePageDialogs page={page} remove={removeConfirm()} />
    </>
  )
}
