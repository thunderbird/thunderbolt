/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ComponentProps } from 'react'
import { ChatSidebarContent } from './chat-sidebar'
import { useCloudChatSidebarState } from './use-cloud-chat-sidebar-state'

export const CloudChatSidebar = (props: ComponentProps<typeof ChatSidebarContent>) => {
  const { threads, recents } = useCloudChatSidebarState(props.chatThreads, props.currentChatThreadId)
  return <ChatSidebarContent {...props} chatThreads={threads} recents={recents} />
}
