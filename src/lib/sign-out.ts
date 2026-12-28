/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AuthClient } from '@/contexts/auth-context'
import { isSsoMode } from '@/lib/auth-mode'
import { clearSessionEnded } from '@/lib/session-ended'
import { getLocalSetting, useLocalSettingsStore } from '@/stores/local-settings-store'

/**
 * Confirm sign-out on the server before clearing local data or leaving the app. Returns false when
 * the server refuses or cannot confirm the sign-out, so callers can offer a retry. SSO goes to
 * `/signed-out`, because a reload would send the browser back through the identity provider.
 * Consumer sign-out returns to local use when standalone mode is active.
 */
export const signOutAndLeave = async (authClient: AuthClient, clearLocal: () => Promise<void>): Promise<boolean> => {
  try {
    const { data, error } = await authClient.signOut({ fetchOptions: { disableSignal: true } })
    if (error) {
      console.error('Failed to sign out:', error)
    }
    if (error || !data?.success) {
      return false
    }
  } catch (error) {
    console.error('Failed to sign out:', error)
    return false
  }

  const localMode = !getLocalSetting('cloudUrl') || getLocalSetting('localMode')
  try {
    await clearLocal()
  } catch (error) {
    console.error('Failed to clear local data:', error)
  }
  // A session check that answered while this sign-out was in flight may have read it as an expiry.
  clearSessionEnded()

  if (localMode && !isSsoMode()) {
    // Deleting local data resets settings; the choice to continue locally survives this logout.
    if (!getLocalSetting('localMode')) {
      useLocalSettingsStore.setState({ cloudUrl: '', localMode: true, serverHasAuthenticated: false })
    }
  }
  window.location.replace(isSsoMode() ? '/signed-out' : localMode ? '/' : '/sign-in')
  return true
}
