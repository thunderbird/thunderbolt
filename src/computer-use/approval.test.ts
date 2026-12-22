/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { useChatStore } from '@/chats/chat-store'
import { createMockChatInstance, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { requestComputerApproval } from './approval'

const origin = 'https://localhost:8000'

describe('NOCA approval', () => {
  afterEach(resetStore)
  it('permits one-shot only, routed to the requesting chat', async () => {
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const result = requestComputerApproval('thread-1', { kind: 'windows' }, origin)
    const pending = useChatStore.getState().sessions.get('thread-1')?.pendingPermission
    expect(pending?.allowRemembered).toBe(false)
    expect(pending?.request.options.map((option) => option.kind)).toEqual(['allow_once', 'reject_once'])
    useChatStore
      .getState()
      .resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await result).toBe(true)
    expect(useChatStore.getState().sessions.get('thread-1')?.pendingPermission).toBeNull()
  })
  it('discloses both operations in the scoped approval', async () => {
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const find = requestComputerApproval('thread-1', { kind: 'find_and_inspect', app_name: 'Notes' }, origin)
    expect(useChatStore.getState().sessions.get('thread-1')?.pendingPermission?.request.toolCall.title).toContain(
      'exactly one matching window',
    )
    useChatStore
      .getState()
      .resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await find).toBe(true)
    const press = requestComputerApproval(
      'thread-1',
      { kind: 'press', state_id: 'state_test', node_ref: '@e1' },
      origin,
    )
    expect(useChatStore.getState().sessions.get('thread-1')?.pendingPermission?.request.toolCall.title).toContain(
      'After pressing',
    )
    useChatStore
      .getState()
      .resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await press).toBe(true)
  })

  it('explicitly describes app-level root selection without authorizing a particular tab', async () => {
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const result = requestComputerApproval(
      'thread-1',
      { kind: 'find_and_inspect', app_name: 'Ghostty', app_level: true },
      origin,
    )
    const pending = useChatStore.getState().sessions.get('thread-1')?.pendingPermission
    expect(pending?.request.toolCall.title).toContain('does not identify a particular tab or document')
    expect(pending?.allowRemembered).toBe(false)
    useChatStore
      .getState()
      .resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await result).toBe(true)
  })

  it('aborting the turn removes the exact approval and does not authorize a later answer', async () => {
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const controller = new AbortController()
    const result = requestComputerApproval('thread-1', { kind: 'windows' }, origin, controller.signal)
    const pending = useChatStore.getState().sessions.get('thread-1')?.pendingPermission
    controller.abort()
    expect(await result).toBe(false)
    expect(useChatStore.getState().sessions.get('thread-1')?.pendingPermission).toBeNull()
    pending?.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await result).toBe(false)
  })
  it('never overwrites a pending permission or asks on a missing chat', async () => {
    await expect(requestComputerApproval('missing', { kind: 'windows' }, origin)).resolves.toBe(false)
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const first = requestComputerApproval('thread-1', { kind: 'windows' }, origin)
    await expect(requestComputerApproval('thread-1', { kind: 'windows' }, origin)).resolves.toBe(false)
    useChatStore.getState().resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'deny' } })
    await expect(first).resolves.toBe(false)
  })
})
