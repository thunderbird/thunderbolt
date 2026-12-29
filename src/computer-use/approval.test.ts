/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { i18n } from '@/i18n'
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
    expect(await result).toBe('allowed')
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
    expect(await find).toBe('allowed')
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
    expect(await press).toBe('allowed')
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
    expect(await result).toBe('allowed')
  })

  it('localizes the consent title, additional reads, and both choices', async () => {
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const locale = i18n.locale
    const label = 'Accessibility control (test locale)'
    // Identity macro test harness uses the interpolated English sentence as its lookup ID.
    i18n.loadAndActivate({
      locale: 'en-ZZ',
      messages: {
        'Press accessibility control': label,
        [`Local computer use (${origin}): ${label} in Notes. The observation or action result may be sent to your selected AI model and stored in this chat.`]:
          '［Local operation on Notes; model and chat disclosure］',
        'If needed, Thunderbolt will reread this same window locally to verify the unchanged target before acting.':
          '［Revalidation disclosure］',
        'After pressing, Thunderbolt will read the same window again so the model can check the effect.':
          '［Post-action disclosure］',
        'Allow once': '［Allow once］',
        Decline: '［Decline］',
      },
    })
    try {
      const result = requestComputerApproval(
        'thread-1',
        { kind: 'press', state_id: 'state_test', node_ref: '@e1' },
        origin,
        undefined,
        'Notes',
      )
      const pending = useChatStore.getState().sessions.get('thread-1')?.pendingPermission
      expect(pending?.request.toolCall.title).toBe(
        '［Local operation on Notes; model and chat disclosure］ ［Revalidation disclosure］ ［Post-action disclosure］',
      )
      expect(pending?.request.options.map((option) => option.name)).toEqual(['［Allow once］', '［Decline］'])
      useChatStore
        .getState()
        .resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'deny' } })
      expect(await result).toBe('declined')
    } finally {
      i18n.activate(locale)
    }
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
    expect(await result).toBe('unavailable')
    expect(useChatStore.getState().sessions.get('thread-1')?.pendingPermission).toBeNull()
    pending?.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await result).toBe('unavailable')
  })
  it('never overwrites a pending permission or asks on a missing chat', async () => {
    await expect(requestComputerApproval('missing', { kind: 'windows' }, origin)).resolves.toBe('unavailable')
    hydrateStore({
      id: 'thread-1',
      chatInstance: createMockChatInstance(),
      chatThread: null,
      selectedModel: null,
      triggerData: null,
    })
    const first = requestComputerApproval('thread-1', { kind: 'windows' }, origin)
    await expect(requestComputerApproval('thread-1', { kind: 'windows' }, origin)).resolves.toBe('busy')
    useChatStore.getState().resolvePendingPermission('thread-1', { outcome: { outcome: 'selected', optionId: 'deny' } })
    await expect(first).resolves.toBe('declined')
  })
})
