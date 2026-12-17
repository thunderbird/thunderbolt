/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { queryOptions, type UseQueryResult } from '@tanstack/react-query'
import type { StatusState } from '@/components/status-indicator'
import type { OrgMcpServer, OrgMcpServerTestResult } from '@shared/org-connections'
import type { AdminApi } from '../../api/client'
import { adminQueryKeys } from '../../api/query-keys'

/**
 * The test the server runs on a saved MCP server with its stored key, one per saved version. The panel
 * runs it; the list row only reads it, so its dot shows what the panel shows.
 */
export const orgMcpServerTestQuery = (api: AdminApi, server: OrgMcpServer) =>
  queryOptions({
    queryKey: adminQueryKeys.orgMcpServers.test(server.id, server.updatedAt),
    queryFn: () => api.orgMcpServers.test({ type: server.type, url: server.url, serverId: server.id }),
    enabled: server.enabled,
    gcTime: 0,
    // A window focus mustn't dial the server again, and a failure isn't retried behind the admin's
    // back; Retry is the panel's button.
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })

/** A server's status from its test: testing, passed, failed, or neutral while no test has run. */
export const orgMcpServerTestStatus = ({
  isFetching,
  data,
  error,
}: Pick<UseQueryResult<OrgMcpServerTestResult>, 'isFetching' | 'data' | 'error'>): StatusState => {
  if (isFetching) {
    return 'connecting'
  }
  // A failed retry keeps the earlier result in `data`; the error is the latest attempt.
  if (error) {
    return 'error'
  }
  if (data?.ok) {
    return 'connected'
  }
  return data ? 'error' : 'neutral'
}
