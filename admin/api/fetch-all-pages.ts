/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { adminPageMaxSize, type Page } from '@shared/admin-api'
import type { AdminApi } from './client'

/** Every item of a cursor-paged list, following the cursor to the last page. */
export const fetchAllPages = async <T>(
  fetchPage: (cursor?: string) => Promise<Page<T>>,
  cursor?: string,
): Promise<T[]> => {
  const page = await fetchPage(cursor)
  return page.nextCursor ? [...page.items, ...(await fetchAllPages(fetchPage, page.nextCursor))] : page.items
}

/**
 * Every local group, for a picker: the groups API has no search, so every page is loaded and the
 * picker filters locally. The one `queryFn` of `adminQueryKeys.groups.listAll()`.
 */
export const listAllGroups = (api: AdminApi) =>
  fetchAllPages((cursor) => api.groups.list({ cursor, limit: adminPageMaxSize }))

/** Every SCIM group of a connection. The one `queryFn` of `adminQueryKeys.connections.scimGroupsAll()`. */
export const listAllScimGroups = (api: AdminApi, connectionId: string) =>
  fetchAllPages((cursor) => api.connections.listScimGroups(connectionId, { cursor, limit: adminPageMaxSize }))
