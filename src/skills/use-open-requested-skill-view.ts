/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useChatStore } from '@/chats/chat-store'
import { useCreateItem } from '@/components/create-item/context'
import { skillsQueryKey } from './use-skills'

/**
 * Open the skill the agent just wrote or asked to show in the skill panel, once per request. The request is an event
 * raised by a tool outside React, so this effect hands it to the panel host and marks it handled.
 */
export const useOpenRequestedSkillView = (chatThreadId: string) => {
  const { openCreateItem } = useCreateItem()
  const queryClient = useQueryClient()
  const request = useChatStore((store) => store.sessions.get(chatThreadId)?.skillViewRequest ?? null)

  useEffect(() => {
    if (!request) {
      return
    }
    // The tool wrote through the DAL, so the cached library may predate its write; the panel waits for the refetch
    // rather than briefly reporting a new skill as missing.
    void queryClient.invalidateQueries({ queryKey: skillsQueryKey })
    openCreateItem({ kind: 'skill-detail', skillName: request.name })
    useChatStore.getState().clearSkillViewRequest(chatThreadId, request.id)
  }, [request, chatThreadId, openCreateItem, queryClient])
}
