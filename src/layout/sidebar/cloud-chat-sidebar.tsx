/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { useAllSyncStreamsHaveSynced, usePowerSync } from '@powersync/react'
import { useQueries, useQuery } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import { cloudHistoryPageSize, type CloudHistoryPage } from '@shared/cloud-history'
import { Button } from '@/components/ui/button'
import { useHttpClient } from '@/contexts/http-client-context'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { ChatSidebarContent } from './chat-sidebar'
import { recentChatsPreviewCount, useSidebarPreviewLimit } from './use-sidebar-preview-state'

type Props = ComponentProps<typeof ChatSidebarContent>

/** Fetch ID batches on demand and subscribe only to headers revealed by Recents. */
export const CloudChatSidebar = (props: Props) => {
  const client = useHttpClient()
  const db = usePowerSync()
  const enabled = useLocalSettingsStore((state) => state.syncEnabled)
  const { hasSynced } = usePowerSyncStatus()
  const limit = useSidebarPreviewLimit(recentChatsPreviewCount)
  const query = (page: number) => ({
    queryKey: ['cloud-history', page],
    enabled: enabled && hasSynced,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      client.get('powersync/history', { searchParams: { page }, signal }).json<CloudHistoryPage>(),
    gcTime: 0,
  })
  // Poll only the head. A change in activity or count there can shift older page boundaries.
  const head = useQuery({ ...query(0), refetchInterval: 30000 })
  const total = head.data?.total ?? 0
  const count = Math.min(limit.visibleCount, total)
  const extraPageCount = Math.max(0, Math.ceil(count / cloudHistoryPageSize) - 1)
  const extra = useQueries({
    queries: Array.from({ length: extraPageCount }, (_, index) => ({
      ...query(index + 1),
      queryKey: ['cloud-history', index + 1, total, head.data?.items[0]?.lastActivityId],
    })),
  })
  const pages = [head, ...extra]
  const batches = pages.flatMap(({ data }, index) => {
    const ids = data?.items.slice(0, count - index * cloudHistoryPageSize).map((item) => item.id)
    return ids?.length ? [ids] : []
  })
  const streams = batches.map((ids) => ({ name: 'cloud_history', parameters: { ids }, ttl: 1, waitForStream: true }))
  const ready = useAllSyncStreamsHaveSynced(db, streams)
  const byId = new Map(props.chatThreads.map((thread) => [thread.id, thread]))
  // Adjacent batches can overlap briefly when an upload changes the sort order.
  const threads = Array.from(new Set(batches.flat())).flatMap((id) => byId.get(id) ?? [])
  const failed = pages.find((page) => page.isError)
  const recents = {
    ...limit,
    total,
    loading: !ready || pages.some((page) => page.isPending),
    retry: failed ? (
      <Button variant="ghost" size="sm" onClick={() => void failed.refetch()}>
        <Trans>Retry loading chats</Trans>
      </Button>
    ) : null,
  }
  return <ChatSidebarContent {...props} chatThreads={threads} recents={recents} />
}
