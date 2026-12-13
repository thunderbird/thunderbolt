/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { adminPageSize, type AdminGroup, type AdminGroupMember, type Page } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'

/**
 * What a group's panels read: the group, its members, and for a local group the agents it is
 * granted. Nothing loads for a new group (`groupId` null).
 */
export const useGroupPanelState = (groupId: string | null) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const group = useQuery({
    queryKey: adminQueryKeys.groups.detail(groupId ?? ''),
    queryFn: () => api.groups.get(groupId!),
    enabled: groupId !== null,
    // A list already holds the group, so the panel opens on its name rather than a skeleton. Only
    // the page's paged lists, whatever their search: the picker's plain `useQuery` holds an array.
    placeholderData: () =>
      queryClient
        .getQueriesData<InfiniteData<Page<AdminGroup>> | AdminGroup[]>({ queryKey: adminQueryKeys.groups.lists })
        .flatMap(([, data]) => (data && 'pages' in data ? data.pages.flatMap((page) => page.items) : []))
        .find((item) => item.id === groupId),
  })
  const members = useCursorList<AdminGroupMember>({
    queryKey: adminQueryKeys.groups.members(groupId ?? ''),
    fetchPage: (cursor) => api.groups.listMembers(groupId!, { cursor, limit: adminPageSize }),
    enabled: groupId !== null,
  })
  // Synced groups are granted agents through their connection, which this panel doesn't read.
  const agents = useQuery({
    queryKey: adminQueryKeys.orgGrants.forLocalGroup(groupId ?? ''),
    queryFn: () => api.orgAgents.listForLocalGroup(groupId!),
    enabled: groupId !== null && group.data?.source.kind === 'local',
  })

  return { groupId, group, members, agents }
}

export type GroupPanelState = ReturnType<typeof useGroupPanelState>
