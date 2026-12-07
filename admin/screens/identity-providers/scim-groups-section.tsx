/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans } from '@lingui/react/macro'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { useScimGroups } from './use-connection-queries'
import { InlineError } from '../../components/inline-error'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'

/** The groups the identity provider pushed over SCIM, read-only. */
export const ScimGroupsSection = ({ connectionId }: { connectionId: string }) => {
  const groups = useScimGroups(connectionId)

  const list = () => {
    if (groups.isLoading) {
      return <ListSkeleton rows={3} variant="flat" />
    }
    if (groups.error && groups.items.length === 0) {
      return <InlineError error={groups.error} />
    }
    if (groups.isEmpty) {
      return (
        <SettingsNoResults>
          <Trans>No groups yet.</Trans>
        </SettingsNoResults>
      )
    }
    return (
      <ul className="flex flex-col divide-y">
        {groups.items.map((group) => (
          <li key={group.id} aria-label={group.displayName} className="flex flex-col gap-0.5 py-3">
            <span className="font-medium">{group.displayName}</span>
            <span className="flex flex-wrap gap-x-3 text-[length:var(--font-size-sm)] text-muted-foreground">
              <code className="break-all">{group.id}</code>
              <span>
                <Plural value={group.memberCount} one="# member" other="# members" />
              </span>
            </span>
          </li>
        ))}
      </ul>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {list()}
      <LoadMoreFooter hasMore={groups.hasMore} isLoading={groups.isLoadingMore} onLoadMore={groups.loadMore} />
    </div>
  )
}
