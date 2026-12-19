/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { invoke } from '@tauri-apps/api/core'
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'

/** Mirrors `McpStatus` in `src-tauri/src/mcp_server.rs`. */
export type McpStatus = {
  enabled: boolean
  running: boolean
  port: number
  error: 'port_in_use' | 'bind_failed' | null
  token: string | null
}

/** The Tauri commands behind the panel; tests supply fakes. */
export type McpServerApi = {
  getStatus: () => Promise<McpStatus>
  setEnabled: (enabled: boolean) => Promise<McpStatus>
  regenerateToken: () => Promise<McpStatus>
}

const tauriApi: McpServerApi = {
  getStatus: () => invoke('mcp_server_status'),
  setEnabled: (enabled) => invoke('mcp_server_set_enabled', { enabled }),
  regenerateToken: () => invoke('mcp_server_regenerate_token'),
}

const mcpStatusQueryKey = ['thunderbolt-mcp-status']
// Shared by both actions so every hook instance (row and panel) sees the latest one's outcome.
const mcpActionMutationKey = ['thunderbolt-mcp-action']

const statusLabels = { running: msg`Running`, off: msg`Off` }

/** Owns the Thunderbolt MCP server's status and the actions that change it. */
export const useThunderboltMcpState = (api: McpServerApi = tauriApi) => {
  const { i18n, t } = useLingui()
  const describeStatus = (current: McpStatus | undefined) => {
    if (!current) {
      return ''
    }
    if (current.error === 'port_in_use') {
      const { port } = current
      return t`Port ${port} is already in use by another app.`
    }
    if (current.error) {
      return t`Couldn't start the server.`
    }
    return i18n._(current.running ? statusLabels.running : statusLabels.off)
  }
  const queryClient = useQueryClient()
  const { data: status } = useQuery({ queryKey: mcpStatusQueryKey, queryFn: api.getStatus })

  const storeStatus = (next: McpStatus) => queryClient.setQueryData(mcpStatusQueryKey, next)
  // Rust may have applied part of a failed change, so read the real status back.
  const failed = (message: string) => (error: Error) => {
    console.error(message, error)
    return queryClient.invalidateQueries({ queryKey: mcpStatusQueryKey })
  }
  const toggle = useMutation({
    mutationKey: mcpActionMutationKey,
    mutationFn: api.setEnabled,
    onSuccess: storeStatus,
    onError: failed('Failed to toggle the Thunderbolt MCP server'),
  })
  const regenerate = useMutation({
    mutationKey: mcpActionMutationKey,
    mutationFn: api.regenerateToken,
    onSuccess: storeStatus,
    onError: failed('Failed to regenerate the Thunderbolt MCP token'),
  })

  // The alert reflects only the latest action, read from the cache so a failure started in another instance counts.
  const latestActionStatus = useMutationState({
    filters: { mutationKey: mcpActionMutationKey },
    select: (mutation) => mutation.state.status,
  }).at(-1)

  return {
    status,
    statusText: describeStatus(status),
    hasError: !!status?.error,
    actionFailed: latestActionStatus === 'error',
    isPending: toggle.isPending || regenerate.isPending,
    setEnabled: (enabled: boolean) => toggle.mutate(enabled),
    regenerateToken: (options?: { onSettled: () => void }) => regenerate.mutate(undefined, options),
  }
}
