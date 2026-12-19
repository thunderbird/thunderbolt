/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useChatStore } from '@/chats/chat-store'
import { PermissionDialogHost } from './permission-dialog-host'

/**
 * On mobile the browser fills the screen over the chat, hiding the inline permission prompt, so a pending request
 * is shown over the browser instead. `data-native-clip` makes the native page shrink above it rather than draw on top.
 */
export const BrowserPermissionOverlay = () => {
  const hasPendingPermission = useChatStore(
    (state) => !!state.sessions.get(state.currentSessionId ?? '')?.pendingPermission,
  )
  if (!hasPendingPermission) {
    return null
  }
  return (
    <div
      data-native-clip
      className="absolute inset-x-0 bottom-0 z-20 border-t bg-background px-3 pb-[var(--modal-footer-inset)] pt-1"
    >
      <PermissionDialogHost />
    </div>
  )
}
