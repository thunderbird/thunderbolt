/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { CreateItemProvider, useCreateItem } from '@/components/create-item/context'
import { useOpenRequestedSkillView } from './use-open-requested-skill-view'
import { skillsQueryKey } from './use-skills'

const chatId = 'chat-a'

const Host = () => {
  useOpenRequestedSkillView(chatId)
  const { request, closeCreateItem } = useCreateItem()
  return (
    <>
      <p data-testid="view">{request?.kind === 'skill-detail' ? `skill:${request.skillName}` : 'none'}</p>
      <button onClick={() => closeCreateItem()}>Close view</button>
    </>
  )
}

const renderHost = (queryClient = new QueryClient()) =>
  render(
    <QueryClientProvider client={queryClient}>
      <CreateItemProvider>
        <Host />
      </CreateItemProvider>
    </QueryClientProvider>,
  )

beforeEach(() => {
  useChatStore.setState({
    currentSessionId: null,
    sessions: new Map([[chatId, { id: chatId, skillDeleteQueue: [] } as unknown as ChatSession]]),
  })
})
afterEach(() => {
  cleanup()
  useChatStore.setState({ sessions: new Map() })
})

describe('useOpenRequestedSkillView', () => {
  it('opens the requested skill once and marks the request handled', () => {
    renderHost()

    act(() => void useChatStore.getState().requestSkillView(chatId, 'notes'))

    expect(screen.getByTestId('view')).toHaveTextContent('skill:notes')
    expect(useChatStore.getState().sessions.get(chatId)?.skillViewRequest).toBeNull()

    // Closing it does not reopen the handled request.
    fireEvent.click(screen.getByRole('button', { name: 'Close view' }))
    expect(screen.getByTestId('view')).toHaveTextContent('none')
  })

  it('opens each new request, including the same skill again', () => {
    renderHost()

    act(() => void useChatStore.getState().requestSkillView(chatId, 'notes'))
    fireEvent.click(screen.getByRole('button', { name: 'Close view' }))
    act(() => void useChatStore.getState().requestSkillView(chatId, 'notes'))

    expect(screen.getByTestId('view')).toHaveTextContent('skill:notes')
  })

  it('opens a request made while the chat was away once it is back', () => {
    useChatStore.getState().requestSkillView(chatId, 'notes')

    renderHost()

    expect(screen.getByTestId('view')).toHaveTextContent('skill:notes')
  })

  it('marks the cached library stale, so the panel waits for a skill the agent has just written', () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(skillsQueryKey, [])
    renderHost(queryClient)

    act(() => void useChatStore.getState().requestSkillView(chatId, 'notes'))

    expect(queryClient.getQueryState(skillsQueryKey)?.isInvalidated).toBe(true)
  })
})
