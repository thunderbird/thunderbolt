/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { Boxes, Plus } from 'lucide-react'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { SettingsSelectableRow } from '@/components/settings/settings-list'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { AdminPage } from '../../components/admin-page'
import { ListErrorState } from '../../components/list-error-state'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import { InlineError } from '../../components/inline-error'
import { itemContextMenuItems } from '../../components/item-actions'
import { groupActions } from './group-actions'
import { GroupSourceBadge } from './group-source-badge'
import { GroupPanel } from './group-panel'
import { UsageLimitControl, useUsageLimits } from '../usage-limits'
import { UsageQueryError } from '../usage/usage-query-error'
import { useGroupsPageState } from './use-groups-page-state'

export const GroupsPage = () => {
  const { t } = useLingui()
  const { page, list, setSearch, isSearching, removingName, remove } = useGroupsPageState()
  const selectedId = page.selectedId
  const { limits, error: limitsError, retry: retryLimits } = useUsageLimits()
  const listFailed = list.items.length === 0 && Boolean(list.error)
  // One failure, one Try again: the list's error state also re-reads the limits when they failed too.
  const retryList = () => {
    list.refetch()
    if (limitsError) {
      retryLimits()
    }
  }

  return (
    <>
      <AdminPage
        title={t`Groups`}
        search={{ placeholder: t`Search groups`, onSearch: setSearch }}
        isEmpty={list.isEmpty && !isSearching}
        action={<PageCreateAction label={t`New Group`} onClick={() => page.requestSelect('new')} />}
        onClose={page.close}
        panel={
          selectedId && (
            // A fresh draft each time the form opens, and a fresh view after a save.
            <GroupPanel key={`${selectedId}:${page.isEditing}`} page={page} />
          )
        }
      >
        {list.isLoading && <ListSkeleton />}
        {listFailed ? <ListErrorState error={list.error} onRetry={retryList} /> : <InlineError error={list.error} />}
        {limitsError && !listFailed && <UsageQueryError error={limitsError} onRetry={retryLimits} />}
        {list.items.length > 0 && (
          <ul className="flex flex-col gap-4">
            {list.items.map((group) => (
              <li key={group.id}>
                <SettingsSelectableRow
                  ariaLabel={t`Open ${group.name}`}
                  isSelected={selectedId === group.id && !page.isEditing}
                  onSelect={() => page.requestSelect(group.id)}
                  contextMenuItems={itemContextMenuItems(groupActions(page, group.id, group.source))}
                  title={group.name}
                  subtitle={<Plural value={group.memberCount} one="# member" other="# members" />}
                  trailingIcon={<GroupSourceBadge source={group.source} />}
                  trailing={
                    limits && (
                      <UsageLimitControl
                        target={{ kind: 'group', groupId: group.id }}
                        name={group.name}
                        ownCents={limits.groupCents(group.id)}
                      />
                    )
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {isSearching && list.isEmpty && (
          <SettingsNoResults>
            <Trans>No matching groups.</Trans>
          </SettingsNoResults>
        )}
        {list.isEmpty && !isSearching && (
          <EmptyState
            icon={Boxes}
            title={t`No groups yet`}
            action={
              <Button size="sm" variant="outline" onClick={() => page.requestSelect('new')}>
                <Plus />
                <Trans>Create your first group</Trans>
              </Button>
            }
          />
        )}
        <LoadMoreFooter hasMore={list.hasMore} isLoading={list.isLoadingMore} onLoadMore={list.loadMore} />
      </AdminPage>
      <ResourcePageDialogs
        page={page}
        remove={{
          title: removingName ? t`Delete ${removingName}?` : t`Delete this group?`,
          description: t`Its members keep their access.`,
          confirmLabel: t`Delete group`,
          onConfirm: remove,
        }}
      />
    </>
  )
}
