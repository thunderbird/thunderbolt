/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { withoutPendingPiHeaders } from '@/lib/message-utils'
import { useThrottledCallback } from '@/hooks/use-throttle'
import type { SaveStreamingMessageFunction, ThunderboltUIMessage } from '@/types'
import { type PropsWithChildren, useEffect, useRef } from 'react'
import { useCurrentChatSession } from './chat-store'
import { useChat as useChat_default } from '@ai-sdk/react'
import { messageBookkeepingThrottleMs } from './chat-throttle'

/**
 * How often, at most, an in-flight assistant message is persisted while it
 * streams. A save also runs immediately when a new step begins (the previous
 * step and its tool results are complete) and restarts this window. Each write
 * serializes the whole growing message and re-encrypts it as a full upload op,
 * so the cadence stays coarse; up to this long of streamed text can be lost on
 * a crash. The authoritative complete save runs in the chat instance's `onFinish`.
 */
export const streamingSaveThrottleMs = 5_000

type SavePartialAssistantMessagesHandlerProps = PropsWithChildren<{
  saveStreamingMessage: SaveStreamingMessageFunction
  useChat?: typeof useChat_default
}>

/**
 * Hook that saves partial assistant messages to the database while the chat is
 * streaming, for crash recovery and other devices following the chat. Uses the lightweight
 * {@link SaveStreamingMessageFunction} fast path (no thread create / title /
 * navigation, no redundant per-save SELECTs). Dependency-injected to avoid
 * mocking modules in tests.
 */
export const SavePartialAssistantMessagesHandler = ({
  children,
  saveStreamingMessage,
  useChat = useChat_default,
}: SavePartialAssistantMessagesHandlerProps) => {
  const { chatInstance, id: chatThreadId } = useCurrentChatSession()

  // Only message notifications are throttled. The SDK's separate status
  // subscription still cancels trailing saves immediately when streaming ends.
  const { status, messages } = useChat({ chat: chatInstance, experimental_throttle: messageBookkeepingThrottleMs })

  const isStreaming = status === 'streaming'

  const lastSeen = useRef<{ id: string; steps: number } | null>(null)

  const throttledSave = useThrottledCallback((message: ThunderboltUIMessage, parentId: string | null) => {
    saveStreamingMessage({ threadId: chatThreadId, message, parentId })
  }, streamingSaveThrottleMs)

  useEffect(() => {
    // The parent is the message immediately before the in-flight assistant turn
    // (its user prompt). Reading it from the in-memory list avoids a per-save
    // `getLastMessage` query and can never self-reference the row being written.
    const latestMessage = messages[messages.length - 1]
    const parentId = messages[messages.length - 2]?.id ?? null

    if (!isStreaming) {
      // onFinish owns the authoritative final save, including errors and aborts.
      // A trailing partial must never overwrite it with an older snapshot.
      throttledSave.cancel()
      return
    }

    if (latestMessage?.role !== 'assistant') {
      return
    }
    const snapshot = withoutPendingPiHeaders(latestMessage)
    const steps = snapshot.parts.filter((part) => part.type === 'step-start').length
    const isBoundary = lastSeen.current?.id === snapshot.id && steps > lastSeen.current.steps
    lastSeen.current = { id: snapshot.id, steps }

    if (!snapshot.parts.some((part) => part.type !== 'step-start')) {
      return
    }
    if (isBoundary) {
      throttledSave.callNow(snapshot, parentId)
      return
    }
    throttledSave(snapshot, parentId)
  }, [messages, isStreaming, throttledSave])

  return children
}
