/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSyncStream } from '@powersync/react'
import { Trans } from '@lingui/react/macro'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { PageFallback } from '@/loading'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

/** Subscribe before the first write too, so a new chat stays in scope when the server acknowledges it. */
export const CloudChat = ({ id, isNew, children }: { id: string; isNew: boolean; children: ReactNode }) => {
  const [draft] = useState(isNew)
  const enabled = useLocalSettingsStore((state) => state.syncEnabled)
  const { connectionStatus, hasSynced } = usePowerSyncStatus()
  const stream = useSyncStream({ name: 'cloud_chat', parameters: { id }, ttl: 1 })
  if (!enabled) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <Trans>Set up encrypted sync to use cloud storage.</Trans>
        <Link className="underline" to="/settings/preferences">
          <Trans>Open sync settings</Trans>
        </Link>
      </div>
    )
  }
  if (!hasSynced || (!draft && !stream?.subscription.hasSynced)) {
    if (connectionStatus === 'disconnected') {
      return (
        <p className="grid h-full place-items-center px-6 text-center" role="status">
          <Trans>Waiting for cloud sync. Check your connection.</Trans>
        </p>
      )
    }
    return <PageFallback />
  }
  return children
}
