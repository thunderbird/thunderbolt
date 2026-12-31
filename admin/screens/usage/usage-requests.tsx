/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useFormatters } from '@/i18n/use-formatters'
import { adminPageSize, type UsageRequest } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { UsageQueryError } from './usage-query-error'
import { UsageSection } from './usage-section'
import { ReviewUsageRequest } from './review-usage-request'

export const UsageRequests = () => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const api = useAdminApi()
  const list = useCursorList({
    queryKey: adminQueryKeys.usage.requests,
    fetchPage: (cursor) => api.usageRequests.list({ cursor, limit: adminPageSize }),
  })
  // A copy of the opened request: a background refetch that drops it must not close the dialog mid-read.
  const [selected, setSelected] = useState<UsageRequest>()
  const [notice, setNotice] = useState<string>()
  const labels = { '5h': t`5-hour limit`, '7d': t`7-day limit`, month: t`Monthly limit` }
  return (
    <UsageSection title={<Trans>Usage requests</Trans>}>
      {notice && <p role="status">{notice}</p>}
      {list.isLoading && <ListSkeleton variant="flat" />}
      {list.isEmpty && (
        <p>
          <Trans>No open requests.</Trans>
        </p>
      )}
      {list.items.length > 0 && (
        <ul className="divide-y" aria-label={t`Usage requests`}>
          {list.items.map((request) => {
            const { id, member, window, createdAt } = request
            const name = member.name || member.email
            return (
              <li key={id} className="flex items-center gap-3 py-2.5">
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium">{name}</span>
                  {member.name && <span className="truncate text-muted-foreground">{member.email}</span>}
                  <div className="flex flex-wrap gap-x-3 text-muted-foreground">
                    <span>{labels[window]}</span>
                    <time dateTime={createdAt}>{formatters.date(createdAt)}</time>
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t`Review request from ${name}`}
                  onClick={() => {
                    setNotice(undefined)
                    setSelected(request)
                  }}
                >
                  <Trans>Review</Trans>
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {list.error && <UsageQueryError error={list.error} onRetry={list.refetch} />}
      <LoadMoreFooter hasMore={list.hasMore} isLoading={list.isLoadingMore} onLoadMore={list.loadMore} />
      {selected && (
        <ReviewUsageRequest
          key={selected.id}
          request={selected}
          onClose={(message) => {
            setSelected(undefined)
            setNotice(message)
          }}
        />
      )}
    </UsageSection>
  )
}
