/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { reconnectSync } from '@/db/powersync/sync-state'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useFormatters } from '@/i18n/use-formatters'
import { Trans, useLingui } from '@lingui/react/macro'
import { Loader2, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'

const stallTimeoutMs = 60_000

/** Offers a reconnect once the download makes no progress for a minute. Remount it to restart the timer. */
const StalledRetry = () => {
  const [stalled, setStalled] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setStalled(true), stallTimeoutMs)
    return () => clearTimeout(timer)
  }, [])

  if (!stalled) {
    return null
  }

  return (
    <Button variant="outline" size="sm" onClick={() => void reconnectSync()}>
      <RefreshCw className="mr-1 size-3" />
      <Trans>Retry</Trans>
    </Button>
  )
}

/** Empty-chat placeholder while the chat's messages are still downloading. */
export const SyncingMessages = () => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const { downloadFraction } = usePowerSyncStatus()

  const percent = downloadFraction === null ? null : formatters.percent(downloadFraction)

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3">
      <div role="status" aria-label={t`Loading…`}>
        <Loader2 aria-hidden="true" className="animate-spin text-muted-foreground" size={24} />
      </div>
      {percent !== null && (
        <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>Downloading messages… {percent}</Trans>
        </p>
      )}
      {/* The SDK holds progress at 1 while it applies the download, which can take a while; not a stall. */}
      {(downloadFraction === null || downloadFraction < 1) && <StalledRetry key={String(downloadFraction)} />}
    </div>
  )
}
