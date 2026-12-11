/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useRef } from 'react'
import { useCurrentChatSession } from './chat-store'
import { useChat as useChat_default } from '@ai-sdk/react'
import { messageBookkeepingThrottleMs } from './chat-throttle'
import type { ThunderboltUIMessage } from '@/types'

type UseChatAutomationProps = {
  useChat?: typeof useChat_default
}

/**
 * The id of the prompt a chat opening on these messages should run: a trailing
 * user message with no reply yet (e.g. an automation's seeded prompt). A prompt
 * stopped before a reload, or a native agent command, does not run again.
 */
export const getOpeningPromptId = (messages: ThunderboltUIMessage[]): string | null => {
  const last = messages.at(-1)
  if (last?.role !== 'user' || last.metadata?.stoppedByUser || last.metadata?.acpCommand) {
    return null
  }
  return last.id
}

export const useChatAutomation = ({ useChat = useChat_default }: UseChatAutomationProps = {}) => {
  const { chatInstance, stopping, openingPromptId } = useCurrentChatSession()

  const { messages } = useChat({ chat: chatInstance, experimental_throttle: messageBookkeepingThrottleMs })

  const hasMessages = messages.length

  const hasTriggeredRef = useRef(false)

  // Run the prompt the chat opened on, while it is still the trailing message.
  // Gated on `stopping`: Stop leaves that prompt trailing (the aborted shell is
  // dropped), so without the gate this effect would restart the very turn the
  // user just cancelled.
  useEffect(() => {
    if (
      !hasTriggeredRef.current &&
      !stopping &&
      openingPromptId !== null &&
      chatInstance?.status === 'ready' &&
      chatInstance.messages.at(-1)?.id === openingPromptId
    ) {
      hasTriggeredRef.current = true
      chatInstance.regenerate().catch((err) => {
        console.error('Auto regenerate error', err)
      })
    }
  }, [chatInstance, hasMessages, stopping, openingPromptId])
}
