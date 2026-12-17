/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AssistantMessage } from './assistant-message'
import { PrivateSourcesContext } from './private-sources-context'
import { SyntheticLoadingPart } from './synthetic-loading-part'
import { UserMessage } from './user-message'
import { ErrorMessage } from './error-message'
import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef } from 'react'
import { useCurrentChatSession } from '@/chats/chat-store'
import { useChat as useChat_default } from '@ai-sdk/react'
import { messageRenderThrottleMs } from '@/chats/chat-throttle'
import { getTurnActivity } from '@/chats/turn-activity'
import { shouldUseViewportPositioning } from '@/chats/use-chat-scroll-handler'
import { isAttachmentPart } from '@/lib/attachments'
import { filterMessageParts } from '@/lib/assistant-message'
import { useHaptics } from '@/hooks/use-haptics'
import { useAttachmentRemediation } from './use-attachment-remediation'
import { useThreadSources } from './use-thread-sources'
import { useTurnOffModelTools } from './use-turn-off-model-tools'
import { isBuiltInAgent } from '@/defaults/agents'
import { QuoteReplyButton } from './quote-reply-button'
import { selectDebugTranscriptsEnabled, useConfigStore } from '@/api/config-store'
import type { ThunderboltUIMessage } from '@/types'
import { useShowCompactionSummary } from '@/content-view/context'
import { CompactionNotice } from '../context-usage'
import { ChatGeneratingContext } from './chat-generating-context'
import { isAskAnswersMessage } from '@/widgets/ask/lib'

const ShareDebugTranscriptAction = lazy(async () => {
  const module = await import('@/components/share-debug-transcript')
  return { default: module.ShareDebugTranscriptAction }
})

// A failed turn leaves an assistant message whose parts render nothing (e.g. a lone
// `step-start`), and an ask widget's answers go out as a hidden user turn. Neither
// may host the share action, or the button ends up floating alone under an
// invisible bubble instead of beside the copy button of the last message the user
// can actually see.
const rendersContent = (message: ThunderboltUIMessage) =>
  message.role === 'user' ? !isAskAnswersMessage(message) : filterMessageParts(message.parts).length > 0

type ChatMessagesProps = {
  useChat?: typeof useChat_default
}

// Memoized so it re-renders only on its own throttled `useChat` messages
// subscription (and chat-store changes), not every time the parent `ChatUI`
// re-renders. ChatUI re-renders at the union of several subscription timers
// (its own messages hook plus `useChatAutomation` / `useChatScrollHandler`), and
// without this, each of those forced this markdown/katex subtree to re-read the
// live message and re-render, multiplying per-token render work well past the
// intended throttle cadence. It takes no props that change (`useChat` defaults
// to the real hook), so the shallow prop compare holds across parent renders.
export const ChatMessages = memo(({ useChat = useChat_default }: ChatMessagesProps) => {
  const {
    id: sessionId,
    chatInstance,
    chatThread,
    retryCount,
    retriesExhausted,
    stopping,
    selectedAgent,
    selectedModel,
    compactionStatus,
    pendingPermission,
    miniAppApprovalQueue,
  } = useCurrentChatSession()
  // A decision card above the composer shrinks the viewport. The reserve that keeps a streaming answer's question
  // pinned near the top would then be blank space the resize scrolls into, pushing the question and the spinner off
  // screen, so the reserve is dropped until the user has answered.
  const awaitingUser = pendingPermission !== null || miniAppApprovalQueue.length > 0
  const showCompactionSummary = useShowCompactionSummary()
  const compacting = compactionStatus === 'compacting'
  const debugTranscriptsEnabled = useConfigStore((state) => selectDebugTranscriptsEnabled(state.config))

  const {
    error: chatError,
    status,
    messages,
    regenerate,
    setMessages,
  } = useChat({
    chat: chatInstance,
    experimental_throttle: messageRenderThrottleMs,
  })
  const { triggerNotification } = useHaptics()

  const visibleMessages = useMemo(() => messages.filter((message) => message.metadata?.oauthRetry !== true), [messages])
  const privateSourceMessageIds = useMemo(() => {
    const start = messages.findIndex((message) =>
      message.metadata?.sources?.some((source) => source.allowRemoteImages === false),
    )
    return new Set(start === -1 ? [] : messages.slice(start).map((message) => message.id))
  }, [messages])
  // All messages, like the request history the model numbered its citations against.
  const threadSources = useThreadSources(messages)
  const lastMessage = useMemo(() => visibleMessages.at(-1), [visibleMessages])
  const shareActionHostId = useMemo(() => visibleMessages.findLast(rendersContent)?.id, [visibleMessages])
  const lastAssistantMessage = useMemo(
    () => visibleMessages.findLast((message) => message.role === 'assistant' && (message.parts?.length ?? 0) > 0),
    [visibleMessages],
  )
  const shareDebugTranscriptAction = useMemo(
    () =>
      debugTranscriptsEnabled &&
      chatThread &&
      visibleMessages.length > 0 &&
      status !== 'submitted' &&
      status !== 'streaming' ? (
        <Suspense fallback={null}>
          <ShareDebugTranscriptAction chatInstance={chatInstance} threadId={chatThread.id} />
        </Suspense>
      ) : undefined,
    [chatInstance, chatThread, debugTranscriptsEnabled, status, visibleMessages.length],
  )

  // `showSubmittedLoading`: `submitted` with no assistant message yet to host the
  // loading indicator, so render it inline here. Shared with the composer's Stop
  // button via getTurnActivity so the two never disagree (THU-791).
  const { isStreaming, isGenerating, isActive, showSubmittedLoading, pendingEmptyTurnRecovery, hasError } =
    getTurnActivity({
      status,
      lastMessage,
      hasChatError: chatError != null,
      retriesExhausted,
      retryCount,
      stopRequested: stopping,
    })
  // An error stays held until onFinish settles it, because it saves the failed reply before it publishes a retry.
  // Stop during the backoff clears the retry state but leaves the error, so `stopping` releases the hold.
  const holdFiles = isActive || (hasError && !retriesExhausted && !stopping)

  const wasStreaming = useRef(false)
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) {
      triggerNotification(chatError ? 'error' : 'success')
    }
    wasStreaming.current = isStreaming
  }, [isStreaming, chatError, triggerNotification])

  // Settings → Models reaches only the built-in agent; external agents run their own model.
  const builtInModel = isBuiltInAgent(selectedAgent) ? selectedModel : undefined

  // Re-deliver a failed turn's attachments as text/images (auto on a detected
  // content-rejection, or via the buttons below). Gate auto-fire on a settled error.
  const { suppressError, deliveryExhausted } = useAttachmentRemediation({
    messages,
    setMessages,
    regenerate,
    error: chatError,
    active: hasError && !isStreaming,
    model: builtInModel,
  })
  const { turnOffTools, isTurningOffTools } = useTurnOffModelTools({ regenerate })

  // Manual override for the latest turn's attachments: re-deliver a single file
  // as text/images and re-run (for when auto-remediation delivered something but
  // the answer was poor). Scoped to the last user message so older bubbles stay
  // presentational and don't re-render while streaming.
  const lastUserMessage = useMemo(
    () => visibleMessages.findLast((message) => message.role === 'user'),
    [visibleMessages],
  )
  const lastUserMessageId = lastUserMessage?.id
  const resendAttachment = useCallback(
    (localFileId: string, target: 'text' | 'images') => {
      setMessages((prev) =>
        prev.map((message) =>
          message.id === lastUserMessageId
            ? {
                ...message,
                parts: message.parts.map((part) =>
                  isAttachmentPart(part) && part.data.localFileId === localFileId
                    ? { ...part, data: { ...part.data, deliverAs: target } }
                    : part,
                ),
              }
            : message,
        ),
      )
      regenerate()
    },
    [lastUserMessageId, setMessages, regenerate],
  )

  const compactionInLastMessage = compacting && isStreaming && lastMessage?.role === 'assistant'
  // Turning tools off targets the model the failed prompt was sent with. Once the user
  // picks another model, Retry is the way forward instead.
  const canTurnOffTools = builtInModel !== undefined && builtInModel.id === lastUserMessage?.metadata?.modelId

  return (
    <ChatGeneratingContext value={isGenerating}>
      <div>
        {visibleMessages.map((message) => {
          const isLast = message.id === lastMessage?.id
          const checkpoint = message.metadata?.contextCompaction
          const hideAssistant = (hasError || pendingEmptyTurnRecovery) && !message.parts?.length

          return (
            <Fragment key={message.id}>
              {message.role === 'assistant' && !hideAssistant && (
                <PrivateSourcesContext value={privateSourceMessageIds.has(message.id)}>
                  <AssistantMessage
                    message={message}
                    sources={threadSources.get(message.id)}
                    isStreaming={isStreaming && isLast}
                    isGenerating={isGenerating && isLast}
                    holdFiles={holdFiles && isLast}
                    isLastMessage={isLast && !awaitingUser && shouldUseViewportPositioning(visibleMessages.length)}
                    isLastAssistantMessage={message.id === lastAssistantMessage?.id}
                    hasReply={!isLast}
                    lastAssistantAction={message.id === shareActionHostId ? shareDebugTranscriptAction : undefined}
                    activity={isLast && compactionInLastMessage ? <CompactionNotice status="compacting" /> : undefined}
                  />
                </PrivateSourcesContext>
              )}
              {/* An ask widget's answers stay out of the transcript; the card shows them. They still
                count as the last message, so the card locks (`hasReply`) and the turn shows as active. */}
              {message.role === 'user' && !isAskAnswersMessage(message) && (
                <UserMessage
                  message={message}
                  lastMessageAction={message.id === shareActionHostId ? shareDebugTranscriptAction : undefined}
                  onResendAttachment={message.id === lastUserMessageId ? resendAttachment : undefined}
                />
              )}
              {checkpoint?.version === 1 && (
                <CompactionNotice status="compacted" onViewSummary={() => showCompactionSummary(checkpoint)} />
              )}
            </Fragment>
          )
        })}

        {compacting && !compactionInLastMessage && <CompactionNotice status="compacting" />}

        {/* Keep a loading indicator up while remediation re-delivers + retries, so
          the suppressed error doesn't leave a blank gap. */}
        {!compacting && (showSubmittedLoading || suppressError || pendingEmptyTurnRecovery) && (
          <SyntheticLoadingPart isStreaming />
        )}

        {/* Show error message if there's an error and remediation isn't taking over */}
        {hasError && !suppressError && (
          <ErrorMessage
            retryCount={retryCount}
            retriesExhausted={retriesExhausted}
            error={chatError}
            onRetry={() => regenerate()}
            deliveryExhausted={deliveryExhausted}
            onTurnOffTools={canTurnOffTools ? () => turnOffTools(sessionId) : undefined}
            isTurningOffTools={isTurningOffTools}
          />
        )}

        {/* Floating "Reply" button over any text selection within a response. */}
        <QuoteReplyButton />
      </div>
    </ChatGeneratingContext>
  )
})

ChatMessages.displayName = 'ChatMessages'
