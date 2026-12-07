/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect } from 'react'
import { useChatStore } from '@/chats/chat-store'
import { useContentView } from '@/content-view/context'

/**
 * Open the skill the agent asked to show with view_skill in the side panel, once per request. The request is an event
 * raised by the tool outside React, so this effect hands it to the content view and marks it handled.
 */
export const useOpenRequestedSkillView = (chatThreadId: string) => {
  const { showSkillView } = useContentView()
  const request = useChatStore((store) => store.sessions.get(chatThreadId)?.skillViewRequest ?? null)

  useEffect(() => {
    if (!request) {
      return
    }
    showSkillView(request.name)
    useChatStore.getState().clearSkillViewRequest(chatThreadId, request.id)
  }, [request, chatThreadId, showSkillView])
}
