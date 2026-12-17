/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { isTauriDesktop } from '@/lib/platform'
import { usePageStore } from '@/pages/page-store'

/** Tabs opened outside any chat share this profile. Keep in step with `DEFAULT_PROFILE` in `browser_profile.rs`. */
export const defaultBrowserProfile = 'default'

/** The persistent browser profile a page uses: one per chat, shared by that chat's tabs. */
export const browserProfileFor = (chatThreadId: string | null | undefined) => chatThreadId ?? defaultBrowserProfile

/**
 * Closes a chat's browser tabs and deletes its cookies, storage and cache from this device.
 * Called when the chat is deleted; a no-op outside the desktop app, where there is no native profile.
 */
export const clearChatBrowserProfile = async (chatThreadId: string): Promise<void> => {
  if (!isTauriDesktop()) {
    return
  }
  const store = usePageStore.getState()
  for (const session of store.sessions.filter((session) => session.chatThreadId === chatThreadId)) {
    store.close(session.id)
  }
  await invoke('browser_clear_profile', { profile: browserProfileFor(chatThreadId) })
}

/**
 * Closes every browser tab and deletes every profile from this device: the user's "clear browser data",
 * and sign-out, account deletion and device revocation, which must not leave one account's logins behind.
 */
export const clearAllBrowserProfiles = async (): Promise<void> => {
  if (!isTauriDesktop()) {
    return
  }
  await invoke('browser_clear_all_profiles')
}
