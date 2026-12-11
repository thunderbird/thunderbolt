/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { needsSyncSetupWizard } from '@/db/encryption'
import { setSyncEnabled } from '@/db/powersync/sync-state'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { trackEvent } from '@/lib/posthog'
import { useEffect, useRef, useState } from 'react'

/**
 * Shared hook for sync toggle state and handlers used by SidebarFooter and
 * PreferencesSettingsPage. Manages syncEnabled state, the sync setup modal,
 * and store subscription for external changes (e.g. sign-in flow).
 *
 * A keyless device is not auto-disabled on mount: the sync connect itself refuses to
 * open the stream without a keyring (`connectToSyncNow`), and leaving the preference on
 * lets the re-enrollment prompt offer recovery; dismissing that wizard without recovering turns
 * it off (`declineSyncSetup`). Turning sync on opens the wizard when setup is needed.
 * `onSetupRequired` lets a caller dismiss its menu before the wizard takes focus.
 */
export const useSyncEnabledToggle = (onSetupRequired?: () => void) => {
  const syncEnabled = useLocalSettingsStore((state) => state.syncEnabled)
  const [syncSetupOpen, setSyncSetupOpen] = useState(false)
  const intent = useRef(0)

  // Unmounting supersedes any toggle still awaiting its setup check, so it cannot enable sync afterwards.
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
    setSyncSetupOpen(false)
  }

  return {
    syncEnabled,
    syncSetupOpen,
    setSyncSetupOpen,
    handleSyncToggle,
    handleSyncSetupComplete,
  }
}
