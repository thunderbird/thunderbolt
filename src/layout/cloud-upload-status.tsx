/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useQuery } from '@powersync/react'
import { useLingui } from '@lingui/react/macro'
import { CloudUpload } from 'lucide-react'
import { TopBanner } from '@/components/ui/top-banner'
import { useQueryClient } from '@tanstack/react-query'
import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

const PendingUploads = createContext(false)

/** Whether this tab still has changes that would be lost on reload. */
export const useCloudUploadPending = () => useContext(PendingUploads)

/** A tab owns its unacknowledged writes. Warn before closing it, including while offline. */
export const CloudUploadProvider = ({ children }: { children: ReactNode }) => {
  const { data } = useQuery('SELECT 1 FROM ps_crud LIMIT 1')
  const pending = data.length > 0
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
      void client.invalidateQueries({ queryKey: ['cloud-history', 0] })
    }
  }, [pending, client])
  return <PendingUploads value={pending}>{children}</PendingUploads>
}

export const CloudUploadStatus = ({ stacked }: { stacked: boolean }) => {
  const { t } = useLingui()
  const enabled = useLocalSettingsStore((state) => state.syncEnabled)
  const { connectionStatus } = usePowerSyncStatus()
  const label =
    enabled && connectionStatus === 'connected'
      ? t`Saving to cloud…`
      : t`Cloud sync disconnected. Keep this tab open until changes finish syncing.`
  return (
    <TopBanner
      label={label}
      title={label}
      stacked={stacked}
      compact
      icon={<CloudUpload className="size-[var(--icon-size-default)]" aria-hidden />}
      description={null}
      actions={null}
    />
  )
}
