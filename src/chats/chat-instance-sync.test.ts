/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getClock } from '@/testing-library'

import type { HttpClient } from '@/lib/http'
import type { FetchFn } from '@/lib/proxy-fetch'
import { convertUIMessageToDbChatMessage } from '@/lib/utils'
import { createMockModel, getCurrentSession, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import type { ThunderboltUIMessage } from '@/types'
import type { ChatInit, ChatOnFinishCallback, ChatStatus } from 'ai'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { useChatStore } from './chat-store'
import { createChatInstance } from './chat-instance'

const threadId = 'thread-1'
const httpClient = {} as HttpClient
const getProxyFetch = (): FetchFn => Object.assign(async () => new Response('ok'), { preconnect: async () => false })
const model = createMockModel({ id: 'model-1' })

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

const emptyReply = (id: string): ThunderboltUIMessage => ({ ...assistantMessage(id, ''), parts: [] })

const toRows = (messages: ThunderboltUIMessage[]) =>
  messages.map((message) => convertUIMessageToDbChatMessage(message, threadId))

/** Let the re-read started when a turn settles finish. */
const flush = () => getClock().tickAsync(0)

/** Open a chat on a real instance whose SDK chat is a stub with a fixed status. */
const openChat = (messages: ThunderboltUIMessage[], status: ChatStatus = 'ready') => {
  let onFinish: ChatOnFinishCallback<ThunderboltUIMessage> | undefined
  /** The thread's rows in the database, as a re-read sees them. */
  let savedRows = toRows(messages)
  const clearError = mock(() => {})
  const createChat = (init: ChatInit<ThunderboltUIMessage>) => {
    onFinish = init.onFinish
    return {
      id: threadId,
      messages: init.messages ?? [],
      status,
      clearError,
      regenerate: mock(async () => {}),
      sendMessage: mock(async () => {}),
      stop: mock(async () => {}),
    } as never
  }
  const instance = createChatInstance(threadId, messages, async () => {}, httpClient, getProxyFetch, {
    createChat,
    trackEvent: () => {},
    getSavedMessages: async () => savedRows,
  })
  hydrateStore({
    chatInstance: instance,
    chatThread: null,
    id: threadId,
    models: [model],
    selectedModel: model,
    triggerData: null,
  })

  /** Finish the current turn with an empty reply, which schedules an auto-retry. */
  const failTurn = () =>
    onFinish!({ message: emptyReply('failed'), messages: [], isAbort: false, isDisconnect: false, isError: true })

  /** Finish the current turn with this reply. */
  const finishTurn = (message: ThunderboltUIMessage) =>
    onFinish!({ message, messages: [], isAbort: false, isDisconnect: false, isError: false })

  const setSavedRows = (rows: ThunderboltUIMessage[]) => {
    savedRows = toRows(rows)
  }
  const setStatus = (next: ChatStatus) => {
    ;(instance as { status: ChatStatus }).status = next
  }

  return { instance, clearError, failTurn, finishTurn, setSavedRows, setStatus }
}

const heldIds = () => getCurrentSession()?.chatInstance.messages.map((message) => message.id)

describe('createChatInstance — applySyncedMessages', () => {
  beforeEach(resetStore)
  afterEach(resetStore)

  it('shows a turn another device is running as its reply grows', () => {
    const prompt = userMessage('a')
    const { instance } = openChat([prompt])

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hel')]))
    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello there')]))

    expect(instance.messages[1]?.parts).toEqual([{ type: 'text', text: 'Hello there' }])
  })

  it('leaves a chat alone while it runs its own turn', () => {
    const prompt = userMessage('a')
    const { instance } = openChat([prompt], 'streaming')

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a'])
  })

  it('leaves a chat alone while an auto-retry waits to fire', async () => {
    const prompt = userMessage('a')
    const { instance, failTurn } = openChat([prompt])
    await failTurn()

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a'])
  })

  it('leaves a chat alone between a retry firing and its request starting', async () => {
    const prompt = userMessage('a')
    const { instance, failTurn } = openChat([prompt])
    const timers: (() => void)[] = []
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((callback: () => void) => {
      timers.push(callback)
      return 0
    }) as unknown as typeof setTimeout
    try {
      await failTurn()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
    // Fire the retry; the stub's request never starts, so the turn stays in that gap.
    timers.forEach((fire) => fire())

    instance.applySyncedMessages(toRows([prompt, emptyReply('failed')]))

    expect(heldIds()).toEqual(['a'])
    expect(getCurrentSession()?.retryCount).toBe(1)
  })

  it('keeps a failed attempt removed once the retry that replaced it succeeds', async () => {
    const prompt = userMessage('a')
    const { instance, failTurn, finishTurn, setSavedRows } = openChat([prompt])
    // The failed attempt is held, then saved by the failing turn.
    instance.messages = [prompt, emptyReply('failed')]
    await failTurn()
    // The retry replaced it with a new reply; rows that arrive meanwhile are skipped.
    const reply = assistantMessage('c', 'Hello')
    instance.messages = [prompt, reply]
    setSavedRows([prompt, emptyReply('failed'), reply])
    instance.applySyncedMessages(toRows([prompt, emptyReply('failed'), reply]))
    await finishTurn(reply)

    await instance.applySkippedSyncedMessages()

    expect(heldIds()).toEqual(['a', 'c'])
  })

  it('leaves a chat alone while its context is compacted', () => {
    const prompt = userMessage('a')
    const { instance } = openChat([prompt])
    useChatStore.getState().updateSession(threadId, { compactionStatus: 'compacting' })

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a'])
  })

  it('merges a reply skipped during compaction once compaction ends', async () => {
    const prompt = userMessage('a')
    const { instance, setSavedRows } = openChat([prompt])
    useChatStore.getState().updateSession(threadId, { compactionStatus: 'compacting' })
    setSavedRows([prompt, assistantMessage('b', 'Hello')])
    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    await instance.applySkippedSyncedMessages()
    expect(heldIds()).toEqual(['a'])

    useChatStore.getState().updateSession(threadId, { compactionStatus: 'idle' })
    await instance.applySkippedSyncedMessages()
    expect(heldIds()).toEqual(['a', 'b'])
  })

  it('merges a reply skipped during retries once they run out', async () => {
    const prompt = userMessage('a')
    const { instance, failTurn, setSavedRows } = openChat([prompt])
    await failTurn()
    setSavedRows([prompt, assistantMessage('b', 'Hello')])
    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))
    expect(heldIds()).toEqual(['a'])

    useChatStore.getState().updateSession(threadId, { retriesExhausted: true })
    await instance.applySkippedSyncedMessages()

    expect(heldIds()).toEqual(['a', 'b'])
  })

  it('keeps the final reply when the rows skipped during the turn predate its save', async () => {
    const prompt = userMessage('a')
    const { instance, finishTurn, setSavedRows, setStatus } = openChat([prompt], 'streaming')
    // This device's own partial save comes back through the watch mid-turn.
    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hel')]))
    const reply = assistantMessage('b', 'Hello there')
    instance.messages = [prompt, reply]
    setSavedRows([prompt, reply])
    setStatus('ready')

    await finishTurn(reply)
    await flush()

    expect(instance.messages[1]?.parts).toEqual([{ type: 'text', text: 'Hello there' }])
  })

  it('drops a re-read that a newer synced result overtook', async () => {
    const prompt = userMessage('a')
    const { instance, setSavedRows } = openChat([prompt])
    useChatStore.getState().updateSession(threadId, { compactionStatus: 'compacting' })
    instance.applySyncedMessages(toRows([prompt]))
    useChatStore.getState().updateSession(threadId, { compactionStatus: 'idle' })
    setSavedRows([prompt, assistantMessage('b', 'Hel')])

    const reread = instance.applySkippedSyncedMessages()
    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))
    await reread

    expect(instance.messages[1]?.parts).toEqual([{ type: 'text', text: 'Hello' }])
  })

  it('follows another device again once a stopped turn has settled', () => {
    const prompt = userMessage('a')
    const { instance } = openChat([prompt])
    useChatStore.getState().updateSession(threadId, { stopping: true })

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a', 'b'])
  })

  it('follows another device after a failed turn and clears the error it replaces', () => {
    const prompt = userMessage('a')
    const { instance, clearError } = openChat([prompt], 'error')

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(heldIds()).toEqual(['a', 'b'])
    expect(clearError).toHaveBeenCalled()
  })

  it("leaves retry and error state alone while another device's reply only grows", () => {
    const prompt = userMessage('a')
    const { instance, clearError } = openChat([prompt, assistantMessage('b', 'Hel')])

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hello')]))

    expect(instance.messages[1]?.parts).toEqual([{ type: 'text', text: 'Hello' }])
    expect(clearError).not.toHaveBeenCalled()
  })

  it('does not roll back a reply whose final save has not landed', () => {
    const prompt = userMessage('a')
    const { instance } = openChat([prompt])
    instance.applySyncedMessages(toRows([prompt]))
    // This device ran a turn; only a partial of its reply is saved so far.
    instance.messages = [prompt, assistantMessage('b', 'Hello there')]

    instance.applySyncedMessages(toRows([prompt, assistantMessage('b', 'Hel')]))

    expect(instance.messages[1]?.parts).toEqual([{ type: 'text', text: 'Hello there' }])
  })

  it('keeps a failed turn failed when only an earlier message changes', () => {
    const messages = [userMessage('a'), assistantMessage('b', 'Hello'), userMessage('c')]
    const { instance } = openChat(messages)
    useChatStore.getState().updateSession(threadId, { retriesExhausted: true })

    instance.applySyncedMessages(toRows([userMessage('a', 'Hi, edited'), ...messages.slice(1)]))

    expect(getCurrentSession()?.retriesExhausted).toBe(true)
  })

  it('keeps following other devices after a synced reply replaces a failed turn', () => {
    const { instance } = openChat([userMessage('a'), emptyReply('b')])
    useChatStore.getState().updateSession(threadId, { retriesExhausted: true })

    instance.applySyncedMessages(toRows([userMessage('a'), assistantMessage('c', 'Hello')]))
    instance.applySyncedMessages(toRows([userMessage('a'), assistantMessage('c', 'Hello'), userMessage('d')]))

    expect(heldIds()).toEqual(['a', 'c', 'd'])
    expect(getCurrentSession()?.retryCount).toBe(0)
    expect(getCurrentSession()?.retriesExhausted).toBe(false)
  })

  it('marks a synced empty reply as a failed turn, and clears it once a reply lands', () => {
    const { instance } = openChat([userMessage('a')])

    instance.applySyncedMessages(toRows([userMessage('a'), emptyReply('b')]))
    expect(getCurrentSession()?.retriesExhausted).toBe(true)

    instance.applySyncedMessages(toRows([userMessage('a'), assistantMessage('b', 'Hello')]))
    expect(getCurrentSession()?.retriesExhausted).toBe(false)
  })
})
