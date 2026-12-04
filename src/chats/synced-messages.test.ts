/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMockChatInstance, getCurrentSession, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { convertUIMessageToDbChatMessage } from '@/lib/utils'
import type { ThunderboltUIMessage } from '@/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { useChatStore } from './chat-store'
import { applySyncedMessages, isSyncedMessage, mergeSyncedMessages, toSavedSnapshot } from './synced-messages'

const userMessage = (id: string, text = 'Hi'): ThunderboltUIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
  metadata: {},
})

const assistantMessage = (id: string, text: string): ThunderboltUIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
  metadata: {},
})

const ids = (messages: ThunderboltUIMessage[] | null | undefined) => messages?.map((message) => message.id)

describe('mergeSyncedMessages', () => {
  it('appends messages saved after the ones held', () => {
    const current = [userMessage('a')]
    const saved = [userMessage('a'), assistantMessage('b', 'Hello')]

    expect(ids(mergeSyncedMessages({ current, base: toSavedSnapshot(current), saved }))).toEqual(['a', 'b'])
  })

  it('takes a reply that grew since the base', () => {
    const current = [userMessage('a'), assistantMessage('b', 'Hel')]
    const saved = [userMessage('a'), assistantMessage('b', 'Hello there')]

    const merged = mergeSyncedMessages({ current, base: toSavedSnapshot(current), saved })

    expect(merged?.[1]).toBe(saved[1])
    expect(merged?.[0]).toBe(current[0])
  })

  it('keeps a message changed here and not saved yet', () => {
    const base = [userMessage('a'), assistantMessage('b', 'Hel')]
    const current = [userMessage('a'), assistantMessage('b', 'Hello there')]
    const saved = [userMessage('a'), assistantMessage('b', 'Hello')]

    expect(mergeSyncedMessages({ current, base: toSavedSnapshot(base), saved })).toBeNull()
  })

  it('returns null when the saved messages match the ones held', () => {
    const current = [userMessage('a'), assistantMessage('b', 'Hello')]
    const saved = current.map((message) => ({ ...message }))

    expect(mergeSyncedMessages({ current, base: new Map(), saved })).toBeNull()
  })

  it('drops a message deleted elsewhere', () => {
    const current = [userMessage('a'), assistantMessage('b', 'Old reply')]
    const saved = [userMessage('a'), assistantMessage('c', 'New reply')]

    expect(ids(mergeSyncedMessages({ current, base: toSavedSnapshot(current), saved }))).toEqual(['a', 'c'])
  })

  it('does not restore a reply this device removed to regenerate it', () => {
    const base = [userMessage('a'), assistantMessage('b', 'First try')]
    const current = [userMessage('a'), assistantMessage('c', 'Second try')]
    const saved = [userMessage('a'), assistantMessage('b', 'First try'), assistantMessage('c', 'Second try')]

    expect(mergeSyncedMessages({ current, base: toSavedSnapshot(base), saved })).toBeNull()
  })

  it('keeps a message this device never saved at the end', () => {
    const base = [userMessage('a')]
    const current = [userMessage('a'), assistantMessage('local', '')]
    const saved = [userMessage('a'), userMessage('b')]

    expect(ids(mergeSyncedMessages({ current, base: toSavedSnapshot(base), saved }))).toEqual(['a', 'b', 'local'])
  })
})

describe('applySyncedMessages', () => {
  const threadId = 'thread-1'
  const toRows = (messages: ThunderboltUIMessage[]) =>
    messages.map((message) => convertUIMessageToDbChatMessage(message, threadId))

  const openChat = (messages: ThunderboltUIMessage[], status: 'ready' | 'streaming' | 'error' = 'ready') => {
    hydrateStore({
      chatInstance: createMockChatInstance(messages, status),
      chatThread: null,
      id: threadId,
      selectedModel: null,
      triggerData: null,
    })
  }

  const heldIds = () => ids(getCurrentSession()?.chatInstance.messages)

  beforeEach(resetStore)
  afterEach(resetStore)

  it('shows a turn another device is running as its reply grows', () => {
    const prompt = userMessage('a')
    openChat([prompt])

    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hel')]))
    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hello there')]))

    const reply = getCurrentSession()?.chatInstance.messages[1]
    expect(reply?.parts).toEqual([{ type: 'text', text: 'Hello there' }])
  })

  it('leaves a chat alone while it runs its own turn', () => {
    const prompt = userMessage('a')
    openChat([prompt], 'streaming')

    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a'])
  })

  it('leaves a chat alone while an auto-retry waits to fire', () => {
    const prompt = userMessage('a')
    openChat([prompt])
    useChatStore.getState().updateSession(threadId, { retryCount: 1 })

    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a'])
  })

  it('follows another device again once a stopped turn has settled', () => {
    const prompt = userMessage('a')
    openChat([prompt])
    useChatStore.getState().updateSession(threadId, { stopping: true })

    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a', 'b'])
  })

  it('follows another device after a failed turn and clears the error it replaces', () => {
    const prompt = userMessage('a')
    openChat([prompt], 'error')

    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a', 'b'])
    expect(getCurrentSession()?.chatInstance.clearError).toHaveBeenCalled()
  })

  it('does not roll back a reply whose final save has not landed', () => {
    const prompt = userMessage('a')
    openChat([prompt])
    applySyncedMessages(threadId, toRows([prompt]))
    // This device ran a turn; only a partial of its reply is saved so far.
    getCurrentSession()!.chatInstance.messages = [prompt, assistantMessage('b', 'Hello there')]

    applySyncedMessages(threadId, toRows([prompt, assistantMessage('b', 'Hel')]))

    expect(getCurrentSession()?.chatInstance.messages[1].parts).toEqual([{ type: 'text', text: 'Hello there' }])
  })

  it('records a prompt sent from another device so this one does not run it', () => {
    openChat([userMessage('a'), assistantMessage('b', 'Hello')])

    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('b', 'Hello'), userMessage('c')]))

    expect(heldIds()).toEqual(['a', 'b', 'c'])
    expect(isSyncedMessage(getCurrentSession()?.chatInstance.messages[2])).toBe(true)
    expect(isSyncedMessage(getCurrentSession()?.chatInstance.messages[0])).toBe(false)
  })

  it('keeps the synced prompt marked when a later merge changes an earlier message', () => {
    openChat([userMessage('a'), assistantMessage('b', 'Hello')])
    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('b', 'Hello'), userMessage('c')]))

    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('b', 'Hello, edited'), userMessage('c')]))

    expect(getCurrentSession()?.chatInstance.messages[1].parts).toEqual([{ type: 'text', text: 'Hello, edited' }])
    expect(isSyncedMessage(getCurrentSession()?.chatInstance.messages[2])).toBe(true)
  })

  it('keeps a failed turn failed when only an earlier message changes', () => {
    openChat([userMessage('a'), assistantMessage('b', 'Hello'), userMessage('c')])
    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('b', 'Hello'), userMessage('c')]))
    useChatStore.getState().updateSession(threadId, { retriesExhausted: true })

    applySyncedMessages(
      threadId,
      toRows([userMessage('a', 'Hi, edited'), assistantMessage('b', 'Hello'), userMessage('c')]),
    )

    expect(getCurrentSession()?.retriesExhausted).toBe(true)
  })

  it('keeps following other devices after a synced reply replaces a turn whose retries ran out', () => {
    openChat([userMessage('a'), { ...assistantMessage('b', ''), parts: [] }])
    useChatStore.getState().updateSession(threadId, { retryCount: 3, retriesExhausted: true })

    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('c', 'Hello')]))
    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('c', 'Hello'), userMessage('d')]))

    expect(heldIds()).toEqual(['a', 'c', 'd'])
    expect(getCurrentSession()?.retryCount).toBe(0)
    expect(getCurrentSession()?.retriesExhausted).toBe(false)
  })

  it('marks a synced empty reply as a failed turn, and clears it once a reply lands', () => {
    openChat([userMessage('a')])

    applySyncedMessages(threadId, toRows([userMessage('a'), { ...assistantMessage('b', ''), parts: [] }]))
    expect(getCurrentSession()?.retriesExhausted).toBe(true)

    applySyncedMessages(threadId, toRows([userMessage('a'), assistantMessage('b', 'Hello')]))
    expect(getCurrentSession()?.retriesExhausted).toBe(false)
  })

  it('ignores a chat with no session', () => {
    applySyncedMessages('missing', toRows([userMessage('a')]))

    expect(useChatStore.getState().sessions.size).toBe(0)
  })
})
