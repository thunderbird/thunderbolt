/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useIsMobile, useIsNativeMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { AnimatePresence, m, type Transition } from 'framer-motion'
import { Loader2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef } from 'react'
import { useChatScrollHandler } from '@/chats/use-chat-scroll-handler'
import { useScrollToMessage } from '@/chats/use-scroll-to-message'
import { loadChatMessageList } from './chat-messages-loader'
import { ChatPromptInput } from './chat-prompt-input'
import { useModelNeedsSetup } from './use-model-needs-setup'
import { ChatModelSetup } from './chat-model-setup'
import { PermissionDialogHost } from './permission-dialog-host'
import { useCurrentChatSession } from '@/chats/chat-store'
import { useChat } from '@ai-sdk/react'
import { statusOnlyThrottleMs } from '@/chats/chat-throttle'
import { useChatAutomation } from '@/chats/use-chat-automation'
import { ScrollToBottomButton } from './scroll-to-bottom-button'
import { AppLogo } from '../app-logo'
import { getGreeting } from './chat-ui-greeting'
import { InAppIncognitoGreeting, useIncognitoSession } from './retention-prototype/in-app/in-app-retention'
import { useLingui } from '@lingui/react/macro'
import { ChatContentReady } from './chat-content-ready'
import { useOpenRequestedSkillView } from '@/skills/use-open-requested-skill-view'

const MiniAppApprovalHost = lazy(() =>
  import('@/mini-apps/mini-app-approval-host').then((module) => ({ default: module.MiniAppApprovalHost })),
)

// Like the Mini App prompt below: only a chat whose agent asked to delete a skill loads the warning.
const SkillDeletePrompt = lazy(() =>
  import('@/skills/skill-delete-prompt').then((module) => ({ default: module.SkillDeletePrompt })),
)

const ChatMessageList = lazy(() => loadChatMessageList().then((module) => ({ default: module.ChatMessageList })))

// One tween drives the whole first-send choreography — the composer's
// center→bottom slide and the message list's entrance — so every moving
// surface follows the same curve and settles together.
const firstSendTween: Transition = { type: 'tween', ease: [0.2, 0.9, 0.1, 1], duration: 0.25 }

const EmptyChatGreeting = () => {
  const { i18n } = useLingui()
  // Dev-only retention prototype: an incognito session greets with what incognito means.
  const incognito = useIncognitoSession() !== null

  return (
    // Crossfades between the two greetings so the switch into incognito reads as one motion.
    <AnimatePresence mode="wait" initial={false}>
      <m.div
        key={incognito ? 'incognito' : 'greeting'}
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -6 }}
        transition={{ duration: 0.2, ease: [0.2, 0.9, 0.1, 1] }}
      >
        {incognito ? (
          <InAppIncognitoGreeting />
        ) : (
          // The logo's transparent padding shifts the combined ink bounds 10px right, so compensate to optically center them.
          <div className="-translate-x-2.5 flex items-center gap-5">
            <AppLogo size={72} className="opacity-60" />
            <span className="font-heading text-3xl font-medium text-muted-foreground">{i18n._(getGreeting())}</span>
          </div>
        )}
      </m.div>
    </AnimatePresence>
  )
}

export default function ChatUI() {
  const { i18n, t } = useLingui()
  const {
    id: chatThreadId,
    chatInstance,
    miniAppApprovalQueue,
    skillDeleteQueue,
    awaitingSyncedMessages,
  } = useCurrentChatSession()
  useOpenRequestedSkillView(chatThreadId)
  const modelNeedsSetup = useModelNeedsSetup()

  // ChatUI only needs the structural "are there any messages" signal (to switch
  // between the empty-state logo and the message list), not per-token content —
  // the message list is rendered by the memoized `ChatMessages`, which owns its
  // own render-throttled messages subscription. Subscribing here at the coarse
  // status-only cadence keeps ChatUI (and its framer-motion `layout` divs) from
  // re-rendering on every streamed token. `status` is a separate, unthrottled
  // useChat subscription (only the messages callback is throttled), so reading
  // it here stays instant regardless of the coarse messages cadence.
  const { messages, status } = useChat({ chat: chatInstance, experimental_throttle: statusOnlyThrottleMs })

  useChatAutomation()

  // Fold the unthrottled `status` into the structural signal: a send within
  // `statusOnlyThrottleMs` of a prior messages notification (hydration on fresh
  // mount, regenerate, quick follow-up) lands on throttleit's trailing edge, so
  // the throttled `messages.length` can read stale 0 for up to that window. The
  // instant `submitted`/`streaming` transition mounts the list immediately.
  const hasMessages = messages.length > 0 || status === 'submitted' || status === 'streaming'
  // A saved chat whose messages are still downloading must not look like a new, empty one.
  const isSyncingMessages = !hasMessages && Boolean(awaitingSyncedMessages)
  const showsEmptyState = !hasMessages && !isSyncingMessages

  const {
    isAtBottom,
    scrollContainer,
    scrollContainerRef,
    scrollHandlers,
    scrollTargetRef,
    scrollToBottom,
    scrollToBottomAndActivate,
    scrollToMessage,
  } = useChatScrollHandler()

  useScrollToMessage({ scrollContainer, scrollToMessage, messages })

  const { isMobile } = useIsMobile()
  const isNativeMobile = useIsNativeMobile()

  // Scroll to bottom instantly when entering an existing chat
  // Effect re-runs when scrollToBottom changes (when container becomes available)
  const hasScrolledInitially = useRef(false)
  useEffect(() => {
    if (hasMessages && !hasScrolledInitially.current) {
      // scrollToBottom returns true if scroll was performed, false if container not ready
      // Only mark as scrolled when it actually succeeds
      const scrolled = scrollToBottom(false)
      if (scrolled) {
        hasScrolledInitially.current = true
      }
    }
  }, [hasMessages, scrollToBottom])

  const showModelSetup = modelNeedsSetup && !hasMessages

  return (
    <div className="h-full w-full" style={{ paddingBottom: 'var(--kb, 0px)' }}>
      {showModelSetup && (
        <div className="flex h-full w-full items-center justify-center overflow-y-auto p-6">
          <ChatModelSetup />
        </div>
      )}
      {/* Keep the composer mounted: new-chat drafts and pending attachments live in memory. */}
      <div
        hidden={showModelSetup}
        className={cn('flex-col h-full overflow-hidden w-full', showModelSetup ? 'hidden' : 'flex', isMobile && 'pb-0')}
      >
        <AnimatePresence mode="wait">
          {hasMessages ? (
            <div key="messages" className="relative flex-1 min-h-0">
              {/* Mobile keeps the composer bottom-anchored, so there is no
                  layout change for framer to slide on the first send (desktop
                  gets its slide from the composer's center→bottom `layout`
                  animation). Slide the list itself up instead, matching the
                  composer tween, so mobile mirrors the desktop motion. */}
              <m.div
                ref={scrollContainerRef}
                {...scrollHandlers}
                initial={{ opacity: 0, y: isMobile ? 24 : 0 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={firstSendTween}
                className="h-full overflow-y-auto hide-scrollbar"
              >
                {/* Scroll captures the full width; the content stays centered.
                    Top padding clears the floating header (--header-inset)
                    plus 1.5rem of breathing room so the first message doesn't
                    sit flush against the header's scrim (which keeps scrolled
                    messages legible behind it). */}
                <div className="mx-auto w-full min-w-[300px] max-w-[728px] space-y-4 px-3 pt-[calc(var(--header-inset)+1.5rem)] pb-0 md:px-4">
                  <Suspense fallback={null}>
                    <ChatMessageList scrollTargetRef={scrollTargetRef} />
                    <ChatContentReady />
                  </Suspense>
                </div>
                {/* Keep the floating control inside the scroller so touch and
                    wheel gestures starting on it scroll the conversation. */}
                <div className="sticky bottom-0 z-10">
                  <ScrollToBottomButton
                    isVisible={!isAtBottom}
                    onClick={() => scrollToBottomAndActivate(true)}
                    className="bottom-6 md:bottom-7"
                  />
                </div>
              </m.div>
            </div>
          ) : isSyncingMessages ? (
            <div
              key="syncing"
              role="status"
              aria-label={t`Loading…`}
              className="flex flex-1 items-center justify-center"
            >
              <Loader2 aria-hidden="true" className="animate-spin text-muted-foreground" size={24} />
            </div>
          ) : isMobile ? (
            <m.div
              key="logo"
              className={cn('flex flex-1 flex-col items-center justify-center gap-4 text-center')}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              // Remove the empty state immediately: an exit animation inside
              // mode="wait" would hide the sent message until it finishes.
            >
              <AppLogo size={72} className="opacity-60" />
              <span className="font-heading text-2xl font-medium text-muted-foreground">{i18n._(getGreeting())}</span>
            </m.div>
          ) : null}
        </AnimatePresence>

        <m.div
          className={cn(
            'relative z-10 px-3 pb-3 md:px-4 md:pb-4 flex',
            isNativeMobile && 'pb-0',
            showsEmptyState && !isMobile && 'flex-1 items-center',
          )}
          initial={false}
          layout
          transition={firstSendTween}
        >
          <m.div className="flex flex-col items-center w-full" layout transition={firstSendTween}>
            {/* Exit fade so the greeting dissolves while the composer slides
                down on the first send — without it the greeting pops out
                abruptly, which reads as a hitch in the otherwise-smooth
                new-chat → real-chat transition. */}
            <AnimatePresence>
              {showsEmptyState && !isMobile && (
                <m.div
                  key="greeting"
                  layout
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0, transition: { duration: 0.15 } }}
                  className="mb-24"
                >
                  <EmptyChatGreeting />
                </m.div>
              )}
            </AnimatePresence>
            <div className="w-full max-w-[696px] min-w-[268px]">
              <PermissionDialogHost />
              {/* The head of the queue is on screen; the rest wait their turn. */}
              {skillDeleteQueue[0] && (
                <Suspense fallback={null}>
                  <SkillDeletePrompt key={skillDeleteQueue[0].id} pending={skillDeleteQueue[0]} />
                </Suspense>
              )}
              {/* Mini App code is kept out of the chat bundle: `ChatUI` is on the
                  landing path, and a static import put the approval prompt —
                  and everything it reaches — into the entry chunk for every
                  user, including the ones who never open an app.

                  Gated on the queue rather than mounted lazily and
                  unconditionally, which would fetch the chunk on every chat view
                  and defeat the split. The queue lives on the session, so the
                  check itself costs no Mini App import. */}
              {miniAppApprovalQueue.length > 0 && (
                <Suspense fallback={null}>
                  <MiniAppApprovalHost />
                </Suspense>
              )}
            </div>
            <m.div className="w-full max-w-[696px] min-w-[268px] rounded-2xl" layout transition={firstSendTween}>
              <ChatPromptInput />
              {!hasMessages && <ChatContentReady />}
            </m.div>
          </m.div>
        </m.div>
      </div>
    </div>
  )
}
