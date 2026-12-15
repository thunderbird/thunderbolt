/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useQuery } from '@powersync/react'
import { Trans } from '@lingui/react/macro'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

/** A tab owns its unacknowledged writes. Warn before closing it, including while offline. */
export const CloudUploadStatus = () => {
  const enabled = useLocalSettingsStore((state) => state.syncEnabled)
  const { connectionStatus } = usePowerSyncStatus()
  const { data } = useQuery('SELECT 1 FROM ps_crud LIMIT 1')
  const pending = enabled && data.length > 0
  const client = useQueryClient()
  useEffect(() => {
    if (!pending) {
      return
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      void client.invalidateQueries({ queryKey: ['cloud-history'] })
    }
  }, [pending, client])
  if (!enabled || (!pending && connectionStatus === 'connected')) {
    return null
  }
  return (
    <p role="status" className="bg-muted px-3 py-2 text-center text-xs">
      {connectionStatus === 'connected' ? (
        <Trans>Saving to cloud…</Trans>
      ) : (
        <Trans>Cloud sync disconnected. Keep this tab open until changes finish syncing.</Trans>
      )}
    </p>
  )
}
