/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'

import type { PermissionOption, RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { useChatStore } from '@/chats/chat-store'
import { createMockChatInstance, hydrateStore, resetStore } from '@/test-utils/chat-store-mocks'
import { BrowserPermissionOverlay } from './browser-permission-overlay'

const request: RequestPermissionRequest = {
  sessionId: 's1',
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' } as PermissionOption,
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' } as PermissionOption,
  ],
  toolCall: {
    toolCallId: 'tc1',
    title: 'Read /etc/passwd',
    kind: 'execute',
    status: 'pending',
  } as RequestPermissionRequest['toolCall'],
}

describe('BrowserPermissionOverlay', () => {
  beforeEach(() => {
    resetStore()
    hydrateStore({
      chatInstance: createMockChatInstance(),
      chatThread: null,
      id: 'session-1',
      selectedModel: null,
      triggerData: null,
    })
  })
  afterEach(cleanup)

  it('renders nothing while no permission request is pending', () => {
    const { container } = render(<BrowserPermissionOverlay />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a pending request inside a native-clip wrapper and resolves it', () => {
    const resolve = mock(() => {})
    useChatStore
      .getState()
      .setPendingPermission('session-1', { agentId: 'agent-1', requestId: 'request-1', request, resolve })
    const { container } = render(<BrowserPermissionOverlay />)

    const wrapper = container.querySelector('[data-native-clip]')!
    expect(wrapper).not.toBeNull()
    expect(wrapper.contains(screen.getByRole('dialog'))).toBe(true)
    expect(screen.getByText('Read /etc/passwd')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(resolve).toHaveBeenCalledWith({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })
})
