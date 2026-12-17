/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useDebounce } from '@/hooks/use-debounce'
import { adminPageSize, type AdminGroup } from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { searchDebounceMs } from '../../api/search-debounce'
import { useCursorList } from '../../api/use-cursor-list'
import { useResourcePageState } from '../../components/use-resource-page-state'

/** The local groups list, the selected group (`new` while creating one), and deleting a group. */
export const useGroupsPageState = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const page = useResourcePageState()
  const [search, setSearch] = useState('')
  // Searched on the server, as Members is: a page holds only some of the groups.
  const q = useDebounce(search.trim(), searchDebounceMs) || undefined
  const list = useCursorList<AdminGroup>({
    queryKey: adminQueryKeys.groups.list(q),
    fetchPage: (cursor) => api.groups.list({ q, cursor, limit: adminPageSize }),
  })

  /** Delete a group; the confirm dialog closes the panel. The deleted group's own reads aren't refetched. */
  const remove = async (groupId: string) => {
    await api.groups.remove(groupId)
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.groups.lists }),
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.members.all }),
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgGrants.all }),
    ])
  }

  // The confirm names the group, from the list or, for one opened by a link, from its own read.
  const removingName = page.removeId
    ? (list.items.find((group) => group.id === page.removeId)?.name ??
      queryClient.getQueryData<AdminGroup>(adminQueryKeys.groups.detail(page.removeId))?.name ??
      '')
    : ''

  return {
    page,
    list,
    setSearch,
    isSearching: q !== undefined,
    removingName,
    remove,
  }
}
