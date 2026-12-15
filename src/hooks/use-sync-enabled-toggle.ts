/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { needsSyncSetupWizard } from '@/db/encryption'
import { setSyncEnabled } from '@/db/powersync/sync-state'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { trackEvent } from '@/lib/posthog'
import { useEffect, useRef, useState } from 'react'

/** Own the Settings sync switch and its explicit encrypted setup flow. */
export const useSyncEnabledToggle = (onSetupRequired?: () => void) => {
  const syncEnabled = useLocalSettingsStore((state) => state.syncEnabled)
  const [syncSetupOpen, setSyncSetupOpen] = useState(false)
  const intent = useRef(0)

  useEffect(
    () => () => {
      intent.current += 1
    },
    [],
  )

  const handleSyncToggle = async (enabled: boolean) => {
    const currentIntent = ++intent.current
    if (!enabled) {
      await setSyncEnabled(false)
      trackEvent('settings_sync_disabled')
      return
    }
    const needsSetup = await needsSyncSetupWizard()
    if (currentIntent !== intent.current) {
      return
    }
    if (needsSetup) {
      onSetupRequired?.()
      setSyncSetupOpen(true)
      return
    }
    await setSyncEnabled(true)
    trackEvent('settings_sync_enabled')
  }

  const handleSyncSetupComplete = async () => {
    intent.current += 1
    await setSyncEnabled(true)
    trackEvent('settings_sync_enabled')
  }

  return {
    syncEnabled,
    syncSetupOpen,
    setSyncSetupOpen,
    handleSyncToggle,
    handleSyncSetupComplete,
  }
}
