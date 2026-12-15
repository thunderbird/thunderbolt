/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSyncStream } from '@powersync/react'
import { Trans } from '@lingui/react/macro'
import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useAuth, useSignInModal } from '@/contexts'
import { setSyncSetupPending } from '@/stores/sync-setup-store'
import { PageFallback } from '@/loading'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

/** Minimal deployments hide Settings, so setup must be reachable from chat itself. */
const EnableCloudSync = () => {
  const { data: session, isPending } = useAuth().useSession()
  const { openSignInModal } = useSignInModal()
  const signedIn = session?.user && !session.user.isAnonymous
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <Trans>Set up encrypted sync to use cloud storage.</Trans>
      <Button disabled={isPending} onClick={signedIn ? () => setSyncSetupPending(true) : openSignInModal}>
        {signedIn ? <Trans>Enable cloud sync</Trans> : <Trans>Sign in</Trans>}
      </Button>
    </div>
  )
}

/** Subscribe before the first write too, so a new chat stays in scope when the server acknowledges it. */
export const CloudChat = ({ id, isNew, children }: { id: string; isNew: boolean; children: ReactNode }) => {
  const [wasNewOnMount] = useState(isNew)
  const enabled = useLocalSettingsStore((state) => state.syncEnabled)
  const { connectionStatus, hasSynced } = usePowerSyncStatus()
  const stream = useSyncStream({ name: 'cloud_chat', parameters: { id }, ttl: 1 })
  if (!enabled) {
    return <EnableCloudSync />
  }
  if (!hasSynced || (!wasNewOnMount && !stream?.subscription.hasSynced)) {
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
