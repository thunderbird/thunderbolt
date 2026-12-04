/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSmoothText } from '@/hooks/use-smooth-text'
import { useAutoScroll } from '@/hooks/use-auto-scroll'
import { AnimatePresence, m } from 'framer-motion'
import { useEffect, useEffectEvent, useRef, useState } from 'react'

type ReasoningDisplayProps = {
  text?: string
  isStreaming: boolean
}

/**
 * Displays reasoning text below the accordion with smart fade-out logic:
 * - Always displays for minimum 3 seconds
 * - Fades out 3 seconds after the reasoning step finishes
 * - Instantly replaced by the next reasoning step if it appears before fade-out
 * - Cleans up timers properly
 */
export const ReasoningDisplay = ({ text, isStreaming }: ReasoningDisplayProps) => {
  const displayedText = useSmoothText(text ?? '', isStreaming)
  const [shouldShow, setShouldShow] = useState(isStreaming)
  const displayStartTimeRef = useRef(Date.now())
  const fadeTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const prevIsStreamingRef = useRef(isStreaming)

  const hasText = Boolean(text && text.trim())

  // Reset shouldShow when streaming starts again
  if (isStreaming && !prevIsStreamingRef.current && !shouldShow) {
    setShouldShow(true)
    displayStartTimeRef.current = Date.now()
  }
  prevIsStreamingRef.current = isStreaming

  const onScheduleFade = useEffectEvent(() => {
    if (!shouldShow || !hasText) {
      return
    }

    if (fadeTimeoutRef.current) {
      clearTimeout(fadeTimeoutRef.current)
    }

    const timeDisplayed = Date.now() - displayStartTimeRef.current
    const minDisplayTime = 3000
    const fadeDelay = 3000

    const remainingMinTime = Math.max(0, minDisplayTime - timeDisplayed)
    const totalWaitTime = remainingMinTime + fadeDelay

    fadeTimeoutRef.current = setTimeout(() => {
      setShouldShow(false)
      fadeTimeoutRef.current = null
    }, totalWaitTime)
  })

  // Handle fade-out logic when streaming stops
  useEffect(() => {
    if (!isStreaming) {
      onScheduleFade()
    }

    return () => {
      if (fadeTimeoutRef.current) {
        clearTimeout(fadeTimeoutRef.current)
        fadeTimeoutRef.current = null
      }
    }
  }, [isStreaming])

  // Follow the bottom of the text so it is obvious the model is still going once it
  // outgrows the viewport. Instant while streaming; smooth easing on every token would lag.
  const { scrollContainerRef, scrollTargetRef, scrollHandlers, resetUserScroll } = useAutoScroll({
    dependencies: [displayedText.length],
    isStreaming,
    rootMargin: '0px',
  })

  // The hook starts with follow disabled; this display has nothing to scroll back to, so engage it.
  useEffect(() => {
    resetUserScroll()
  }, [resetUserScroll])

  // Reserve height only while the ephemeral reasoning is shown, so it collapses
  // once faded. A stopped reasoning-only turn never gets a text part to unmount
  // this display, so an unconditional reserve would leave a permanent blank gap.
  return (
    <div className={`relative mt-1${shouldShow ? ' min-h-[200px]' : ''}`}>
      <AnimatePresence mode="wait">
        {shouldShow && hasText && (
          <m.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.2 }}
            className="relative ml-4 border-l-2 border-border/70 text-muted-foreground leading-relaxed text-[length:var(--font-size-chat)]"
          >
            <div className="max-h-[200px] hide-scrollbar py-2 pl-3 pr-4" ref={scrollContainerRef} {...scrollHandlers}>
              {displayedText}
              <div ref={scrollTargetRef} />
            </div>
            <div className="pointer-events-none absolute inset-x-0 top-0 h-8 bg-gradient-to-b from-background to-transparent" />
          </m.div>
        )}
      </AnimatePresence>
    </div>
  )
}
