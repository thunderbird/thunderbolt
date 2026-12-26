/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useEffectEvent } from 'react'
import { useAuth } from '@/contexts'
import { needsSyncSetupWizard } from '@/db/encryption'
import { isSyncEnabled } from '@/db/powersync/sync-state'
import { isTauriDesktop } from '@/lib/platform'
import type { McpAccess } from '@/mcp-server/server'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useMcpRemoteStore } from '@/stores/mcp-remote-store'

type McpAccessInput = {
  cloudUrl: string
  localMode: boolean
  hasUser: boolean
  syncEnabled: boolean
  needsSyncSetup: () => Promise<boolean>
}

/**
 * Decides whether the MCP server may serve data. Signed out wins over locked, and the sync-setup check only runs when
 * sync is on. Anonymous sessions count as signed in, as in `useAuthGate`.
 */
export const resolveMcpAccess = async ({
  cloudUrl,
  localMode,
  hasUser,
  syncEnabled,
  needsSyncSetup,
}: McpAccessInput): Promise<McpAccess> => {
  if (cloudUrl && !localMode && !hasUser) {
    return 'signed_out'
  }
  if (syncEnabled && (await needsSyncSetup())) {
    return 'locked'
  }
  return 'ready'
}

/**
 * Connects the in-webview MCP server to its transports: the Tauri shell's local listener (desktop only) and the
 * remote iroh listener (every platform, while remote access is on).
 */
export const useThunderboltMcpBridge = () => {
  const { data: session } = useAuth().useSession()
  const hasUser = !!session?.user
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const localMode = useLocalSettingsStore((state) => state.localMode)

  const remoteEnabled = useMcpRemoteStore((state) => state.enabled)
  const secretKeyHex = useMcpRemoteStore((state) => state.secretKeyHex)

  const getAccess = useEffectEvent(() =>
    resolveMcpAccess({
      cloudUrl,
      localMode,
      hasUser,
      syncEnabled: isSyncEnabled(),
      needsSyncSetup: needsSyncSetupWizard,
    }),
  )

  useEffect(() => {
    if (!isTauriDesktop()) {
      return
    }
    // A dynamic import keeps the MCP SDK out of the web and mobile entry chunk.
    const start = async () => {
      try {
        const { startMcpBridge } = await import('@/mcp-server/bridge')
        return await startMcpBridge(() => getAccess())
      } catch (error) {
        console.error('MCP bridge failed to start', error)
        return undefined
      }
    }
    const subscription = start()
    const stop = async () => {
      const unlisten = await subscription
      unlisten?.()
    }
    return () => {
      void stop()
    }
  }, [])

  useEffect(() => {
    if (!remoteEnabled || !secretKeyHex) {
      return
    }
    const controller = new AbortController()
    // A dynamic import keeps the MCP SDK and the wasm out of the entry chunk.
    void import('@/mcp-server/remote-listener')
      .then(({ startMcpRemoteListener }) =>
        startMcpRemoteListener({ secretKeyHex, getAccess: () => getAccess(), signal: controller.signal }),
      )
      .catch((error) => {
        console.error('Thunderbolt MCP remote listener failed', error)
        // Closes a prompt left open by the dead loop. `enabled` stays set so a reload or off/on retries.
        controller.abort()
      })
    return () => controller.abort()
  }, [remoteEnabled, secretKeyHex])
}
