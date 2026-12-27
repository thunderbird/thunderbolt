/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { selectMinimalMode } from '@/api/config-store'
import { savedMemoriesDefault } from '@/defaults/settings'
import { useConfigCapability } from '@/hooks/use-config-capability'
import { usePowerSyncStatus } from '@/hooks/use-powersync-status'
import { useSettings } from '@/hooks/use-settings'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useState } from 'react'
import { useNavigate } from 'react-router'

/**
 * Whether to show the one-time notice that Saved memories is now on by default, and the two ways to close it.
 *
 * Only existing users see it: onboarding was done when settings loaded, Saved memories is on, and the notice has not
 * been seen. The onboarding memory step and the Saved memories switch in Settings → Memory both mark it seen, so new
 * users and anyone who sets the switch never see it. Users with Saved memories off never see it. Closing it either way
 * marks it seen in settings, so it syncs to the user's other devices.
 */
export const useMemoryDefaultNoticeState = () => {
  const navigate = useNavigate()
  // Minimal mode hides Settings, so the notice would point to a page the user cannot open.
  const minimalMode = useConfigCapability(selectMinimalMode)
  const syncEnabled = useLocalSettingsStore((state) => state.syncEnabled)
  const { hasSynced } = usePowerSyncStatus()
  // While settings load, `onboardedAtLoad` below stays null, so the notice cannot flash before they arrive.
  const { userHasCompletedOnboarding, memoryEnabled, memoryDefaultNoticeSeen, sessionHistoryEnabled } = useSettings({
    user_has_completed_onboarding: false,
    memory_enabled: savedMemoriesDefault,
    memory_default_notice_seen: false,
    session_history_enabled: false,
  })
  const [dismissed, setDismissed] = useState(false)
  // Onboarding as it stood when settings loaded. A sign-in that marks it done mid-session waits for the next launch:
  // until then the device may still be setting up sync and hold only its own seeds.
  const [onboardedAtLoad, setOnboardedAtLoad] = useState<boolean | null>(null)
  if (onboardedAtLoad === null && !userHasCompletedOnboarding.isLoading) {
    setOnboardedAtLoad(userHasCompletedOnboarding.value)
  }

  const isOpen =
    // Same gate as OnboardingDialog: where onboarding is skipped, the onboarding flag only marks a returning sign-in.
    import.meta.env.VITE_SKIP_ONBOARDING !== 'true' &&
    !minimalMode &&
    // Before its first sync a device holds only its own seeds, not a seen flag set on another device.
    (!syncEnabled || hasSynced) &&
    onboardedAtLoad === true &&
    memoryEnabled.value &&
    !memoryDefaultNoticeSeen.value &&
    // Nothing seeds it, so a stored value means the user already saw the memory controls (the 0.1.177 onboarding step).
    !sessionHistoryEnabled.rawSetting?.value &&
    !dismissed

  // Hide only once the flag is stored, so a failed write leaves the notice up instead of losing it silently.
  const markSeen = async () => {
    await memoryDefaultNoticeSeen.setValue(true)
    setDismissed(true)
  }

  const openSettings = async () => {
    navigate('/settings/memory')
    await markSeen()
  }

  return { isOpen, dismiss: markSeen, openSettings }
}
