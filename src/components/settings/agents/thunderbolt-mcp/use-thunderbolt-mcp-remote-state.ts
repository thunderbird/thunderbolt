/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { useMcpRemoteStore } from '@/stores/mcp-remote-store'

const statusLabels = { off: msg`Off`, connecting: msg`Connecting…`, on: msg`On` }

/** Owns the remote Thunderbolt MCP settings: the switch, the derived status, and the command and config to connect. */
export const useThunderboltMcpRemoteState = () => {
  const { i18n } = useLingui()
  const enabled = useMcpRemoteStore((state) => state.enabled)
  const ticket = useMcpRemoteStore((state) => state.ticket)
  const secretKeyHex = useMcpRemoteStore((state) => state.secretKeyHex)
  const approvedNodes = useMcpRemoteStore((state) => state.approvedNodes)
  const setEnabled = useMcpRemoteStore((state) => state.setEnabled)
  const revoke = useMcpRemoteStore((state) => state.revoke)
  const resetKey = useMcpRemoteStore((state) => state.resetKey)

  const statusLabel = !enabled ? statusLabels.off : ticket ? statusLabels.on : statusLabels.connecting
  const configSnippet = ticket
    ? JSON.stringify(
        { mcpServers: { thunderbolt: { command: 'thunderbolt', args: ['mcp', 'connect', ticket] } } },
        null,
        2,
      )
    : null

  return {
    enabled,
    ticket,
    hasSecret: secretKeyHex !== null,
    approvedNodes,
    statusText: i18n._(statusLabel),
    command: ticket ? `claude mcp add thunderbolt -- thunderbolt mcp connect ${ticket}` : null,
    configSnippet,
    setEnabled,
    revoke,
    resetKey,
  }
}
