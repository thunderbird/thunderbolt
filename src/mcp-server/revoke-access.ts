/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { isTauriDesktop } from '@/lib/platform'

/** The Tauri commands that revoke access; tests supply fakes. */
export type McpRevokeIo = {
  regenerateToken: () => Promise<unknown>
  disable: () => Promise<unknown>
}

const tauriIo: McpRevokeIo = {
  regenerateToken: () => invoke('mcp_server_regenerate_token'),
  disable: () => invoke('mcp_server_set_enabled', { enabled: false }),
}

/**
 * Cuts every local MCP client off and turns the listener off, so the next account must enable it
 * itself. Rotating the token first matters: disabling alone keeps the persisted token, and
 * re-enabling would let a client of the previous account back in. A no-op outside the desktop app.
 * Both steps run even if the first fails, then the first failure is thrown.
 */
export const revokeMcpAccess = async (io: McpRevokeIo = tauriIo): Promise<void> => {
  if (!isTauriDesktop()) {
    return
  }
  const [rotated] = await Promise.allSettled([io.regenerateToken()])
  await io.disable()
  if (rotated.status === 'rejected') {
    throw rotated.reason
  }
}
