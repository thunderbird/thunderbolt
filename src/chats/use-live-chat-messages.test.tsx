/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock } from 'bun:test'
import { getOrCreateChatThread } from '@/dal/chat-threads'
import { createModel } from '@/dal/models'
import { saveMessagesWithContextUpdate, saveStreamingAssistantMessage } from '@/dal/chat-messages'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { createMockChatInstance, getCurrentSession, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { renderWithReactivity } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import type { ChatMessage, ThunderboltUIMessage } from '@/types'
import { useChatStore } from './chat-store'
import { useLiveChatMessages } from './use-live-chat-messages'

const threadId = 'thread-1'

const Harness = ({ isReady = true }: { isReady?: boolean }) => {
  useLiveChatMessages(threadId, isReady)
  return null
}

const settle = () => act(async () => getClock().runAllAsync())

const prompt: ThunderboltUIMessage = { id: 'a', role: 'user', parts: [{ type: 'text', text: 'Hi' }], metadata: {} }
const reply = (text: string): ThunderboltUIMessage => ({
  id: 'b',
  role: 'assistant',
  parts: [{ type: 'text', text }],
  metadata: {},
})

const openChat = (messages: ThunderboltUIMessage[]) =>
  hydrateStore({
    chatInstance: createMockChatInstance(messages, 'ready'),
    chatThread: null,
    id: threadId,
    selectedModel: null,
    triggerData: null,
  })

/** The reply in the latest saved rows handed to the open session. */
const heldReply = () => {
  const apply = getCurrentSession()?.chatInstance.applySyncedMessages as Mock<(rows: ChatMessage[]) => void>
  return apply.mock.calls.at(-1)?.[0].find((row) => row.id === 'b')?.parts
}

describe('useLiveChatMessages', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    resetStore()
    await createModel(getDb(), { id: 'model-1', name: 'Model', provider: 'tinfoil', model: 'test', enabled: 1 })
    await getOrCreateChatThread(getDb(), threadId, 'model-1')
    await saveMessagesWithContextUpdate(getDb(), threadId, [prompt])
  })
  afterEach(() => {
    cleanup()
    resetStore()
  })

  it('streams a reply another device saves into the open chat', async () => {
    openChat([prompt])
    const { triggerChange } = renderWithReactivity(<Harness />, { tables: ['chat_messages'] })
    await settle()

    await saveStreamingAssistantMessage(getDb(), threadId, reply('Hel'), prompt.id)
    triggerChange(['chat_messages'])
    await settle()
    expect(heldReply()).toEqual([{ type: 'text', text: 'Hel' }])

    await saveStreamingAssistantMessage(getDb(), threadId, reply('Hello there'), prompt.id)
    triggerChange(['chat_messages'])
    await settle()
    expect(heldReply()).toEqual([{ type: 'text', text: 'Hello there' }])
  })

  it('waits for the session before watching', async () => {
    openChat([prompt])
    const { triggerChange } = renderWithReactivity(<Harness isReady={false} />, { tables: ['chat_messages'] })
    await settle()

    await saveStreamingAssistantMessage(getDb(), threadId, reply('Hello'), prompt.id)
    triggerChange(['chat_messages'])
    await settle()

    expect(heldReply()).toBeUndefined()
  })

  it('starts watching once the session is ready', async () => {
    openChat([prompt])
    const { triggerChange, rerender } = renderWithReactivity(<Harness isReady={false} />, {
      tables: ['chat_messages'],
    })
    await settle()
    await saveStreamingAssistantMessage(getDb(), threadId, reply('Hello'), prompt.id)

    rerender(<Harness isReady />)
    triggerChange(['chat_messages'])
    await settle()

    expect(heldReply()).toEqual([{ type: 'text', text: 'Hello' }])
  })

  it('merges skipped rows when the session changes, and stops after unmount', async () => {
    openChat([prompt])
    const { rerender } = renderWithReactivity(<Harness />, { tables: ['chat_messages'] })
    await settle()
    const applySkipped = getCurrentSession()?.chatInstance.applySkippedSyncedMessages as Mock<() => Promise<void>>

    act(() => {
      useChatStore.getState().updateSession(threadId, { compactionStatus: 'idle' })
    })
    expect(applySkipped).toHaveBeenCalled()

    rerender(<></>)
    applySkipped.mockClear()
    act(() => {
      useChatStore.getState().updateSession(threadId, { compactionStatus: 'idle' })
    })
    expect(applySkipped).not.toHaveBeenCalled()
  })

  it('stops after the chat unmounts', async () => {
    openChat([prompt])
    const { triggerChange, rerender } = renderWithReactivity(<Harness />, { tables: ['chat_messages'] })
    await settle()
    rerender(<></>)

    await saveStreamingAssistantMessage(getDb(), threadId, reply('Hello'), prompt.id)
    triggerChange(['chat_messages'])
    await settle()

    expect(heldReply()).toBeUndefined()
  })
})
