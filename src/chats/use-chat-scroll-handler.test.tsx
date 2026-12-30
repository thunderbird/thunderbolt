/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMockChatInstance, createMockUseChat, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { useAutoScroll } from '@/hooks/use-auto-scroll'
import { useChatScrollHandler } from './use-chat-scroll-handler'

type UseAutoScroll = typeof useAutoScroll

/** Render the chat with a known scroll position and a real store session. */
const renderScroll = (isAtBottom: boolean, status: 'ready' | 'streaming' = 'ready') => {
  const chatInstance = createMockChatInstance([], status)
  hydrateStore({ chatInstance, chatThread: null, id: 'thread-1', selectedModel: null, triggerData: null })
  const scroll = {
    scrollContainerRef: () => {},
    scrollTargetRef: () => {},
    scrollToBottom: mock(() => true),
    scrollToElement: () => true,
    resetUserScroll: mock(() => {}),
    disableAutoScroll: () => {},
    scrollHandlers: { onWheel: () => {}, onTouchStart: () => {} },
    isAtBottom,
  }
  const autoScroll = mock<UseAutoScroll>(() => scroll)
  const view = renderHook(
    () => useChatScrollHandler({ useChat: createMockUseChat(chatInstance), useAutoScroll: autoScroll }),
    { wrapper: createQueryTestWrapper() },
  )
  return { ...view, scroll, autoScroll, chatInstance }
}

describe('useChatScrollHandler', () => {
  beforeEach(() => {
    resetStore()
  })

  afterEach(() => {
    cleanup()
    resetStore()
  })

  it('scrolls without reactivating automatic follow', () => {
    const { result, scroll } = renderScroll(false)
    act(() => {
      result.current.scrollToBottom()
      result.current.scrollToBottom(false)
    })
    expect(scroll.scrollToBottom.mock.calls).toEqual([[], [false]])
    expect(scroll.resetUserScroll).not.toHaveBeenCalled()
  })

  it('tracks message changes while the answer streams', () => {
    const { autoScroll, chatInstance, rerender } = renderScroll(true, 'streaming')
    const before = autoScroll.mock.lastCall?.[0]?.dependencies
    chatInstance.messages = [{ id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'Hello' }] }]
    rerender()
    const options = autoScroll.mock.lastCall?.[0]
    expect(options).toMatchObject({ smooth: true, isStreaming: true })
    expect(options?.dependencies).not.toEqual(before)
  })

  describe('when the conversation container resizes', () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const disconnect = mock(() => {})
    let resize = () => {}

    beforeEach(() => {
      disconnect.mockClear()
      globalThis.ResizeObserver = class {
        constructor(callback: ResizeObserverCallback) {
          resize = () => callback([], this)
        }
        observe() {}
        unobserve() {}
        disconnect = disconnect
      }
    })

    afterEach(() => {
      globalThis.ResizeObserver = originalResizeObserver
    })

    const renderAttached = (isAtBottom: boolean) => {
      const { result, scroll } = renderScroll(isAtBottom)
      expect(result.current.isAtBottom).toBe(isAtBottom)
      const container = document.createElement('div')
      act(() => result.current.scrollContainerRef(container))
      // The observer reports the size it starts with; that is not a resize.
      act(() => resize())
      scroll.scrollToBottom.mockClear()
      return { result, container, scrollToBottom: scroll.scrollToBottom }
    }

    it('keeps a conversation resting at the end pinned there, without animating', () => {
      const { result, container, scrollToBottom } = renderAttached(true)

      expect(result.current.scrollContainer).toBe(container)
      act(() => resize())

      expect(scrollToBottom).toHaveBeenCalledTimes(1)
      expect(scrollToBottom).toHaveBeenCalledWith(false, true)
    })

    it('leaves a conversation the user scrolled away from where it is', () => {
      const { scrollToBottom } = renderAttached(false)

      act(() => resize())

      expect(scrollToBottom).not.toHaveBeenCalled()
    })

    it('stops observing when the container detaches', () => {
      const { result } = renderAttached(true)

      act(() => result.current.scrollContainerRef(null))

      expect(disconnect).toHaveBeenCalled()
      expect(result.current.scrollContainer).toBeNull()
    })
  })
})
