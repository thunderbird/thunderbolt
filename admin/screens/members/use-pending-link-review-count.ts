/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery } from '@tanstack/react-query'
import { adminPageMaxSize, type ListInvitationsQuery, type ListLinkReviewsQuery } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

// There's no count endpoint: one full page means "100 or more", which the badge shows as 99+.
const pendingQuery: ListLinkReviewsQuery = { status: 'pending', limit: adminPageMaxSize }
const inReviewQuery: ListInvitationsQuery = { status: 'in_review', limit: adminPageMaxSize }

/**
 * What waits for an admin on Members, for the sidebar badge: the pending link reviews and the
 * invitations held for review. Null until both answer.
 */
export const usePendingLinkReviewCount = (): number | null => {
  const api = useAdminApi()
  const reviews = useQuery({
    queryKey: adminQueryKeys.linkReviews.list(pendingQuery),
    queryFn: () => api.linkReviews.list(pendingQuery),
  })
  const invitations = useQuery({
    queryKey: adminQueryKeys.invitations.list(inReviewQuery),
    queryFn: () => api.invitations.list(inReviewQuery),
  })
  return reviews.data && invitations.data ? reviews.data.items.length + invitations.data.items.length : null
}
