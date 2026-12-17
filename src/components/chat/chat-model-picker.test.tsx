/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useChatStore } from '@/chats/chat-store'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { builtInAgent } from '@/defaults/agents'
import {
  createMockChatInstance,
  createMockChatThread,
  createMockModel,
  hydrateStore,
  resetStore,
} from '@/test-utils/chat-store-mocks'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { CreateItemProvider } from '@/components/create-item/context'
import { CreateRequestProbe } from '@/test-utils/create-request-probe'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import type { Agent } from '@/types/acp'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { MemoryRouter } from 'react-router'
import type { ReactNode } from 'react'
import { ChatModelPicker } from './chat-model-picker'
import { getDb } from '@/db/database'
import { orgPoliciesTable } from '@/db/tables'

const remoteAcpAgent: Agent = {
  id: 'remote-1',
  name: 'Remote Agent',
  type: 'remote-acp',
  transport: 'websocket',
  url: 'wss://example.com',
  description: null,
  icon: null,
  isSystem: 0,
  enabled: 1,
  deletedAt: null,
  userId: 'user-1',
}

const managedAcpAgent: Agent = {
  ...remoteAcpAgent,
  id: 'managed-1',
  name: 'Managed Agent',
  type: 'managed-acp',
}

const managedHttpAgent: Agent = {
  ...remoteAcpAgent,
  id: 'hosted-agent',
  name: 'Assistant',
  type: 'managed-http',
  transport: 'http',
  url: '/v1/agent/chat',
  isSystem: 1,
  userId: null,
}

const gpt4 = createMockModel({ id: 'model-1', name: 'GPT-4', provider: 'thunderbolt', isSystem: 1 })
const gpt5 = createMockModel({ id: 'model-2', name: 'GPT-5', provider: 'thunderbolt', isSystem: 1 })

const QueryWrapper = createQueryTestWrapper()

/** Wraps the query/provider tree in the app-wide create context, plus a
 *  router for the probe's `useLocation` (the picker itself no longer
 *  navigates). */
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <MemoryRouter>
    <CreateItemProvider>
      <QueryWrapper>{children}</QueryWrapper>
    </CreateItemProvider>
  </MemoryRouter>
)

/** Hydrates the store with a built-in session, then patches the agent.
 *  `hydrateStore` always assigns `builtInAgent`, so we mutate the session map
 *  directly to avoid the DB write `setSelectedAgent` does. */
const setupWithAgent = (agent: Agent, models = [gpt4, gpt5]) => {
  hydrateStore({
    chatInstance: createMockChatInstance(),
    chatThread: createMockChatThread(),
    id: 'thread-1',
    models,
    selectedModel: models[0],
    triggerData: null,
  })

  useChatStore.setState((state) => {
    const session = state.sessions.get('thread-1')
    if (!session) {
      return state
    }
    const nextSessions = new Map(state.sessions)
    nextSessions.set('thread-1', { ...session, selectedAgent: agent })
    return { sessions: nextSessions }
  })
}

/** The selector's trigger button, located from its visible label. */
const getModelTrigger = () => {
  const trigger = screen.getByText('GPT-4').closest('button')
  if (!trigger) {
    throw new Error('Model trigger button not found')
  }
  return trigger
}

describe('ChatModelPicker', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(() => {
    resetStore()
  })

  afterEach(async () => {
    cleanup()
    // The client outlives each test, and fake timers never run its gcTime sweep: without this, one
    // test's cached `org-policies` (personal models off) hides Add Model in whichever test runs next.
    QueryWrapper.queryClient.clear()
    resetStore()
    restoreViewport()
    await resetTestDatabase()
  })

  it('renders the model selector when the selected agent is built-in', () => {
    setupWithAgent(builtInAgent)

    render(<ChatModelPicker />, { wrapper: TestWrapper })

    expect(screen.getByText('GPT-4')).toBeInTheDocument()
  })

  it('renders nothing when the selected agent is remote-acp', () => {
    setupWithAgent(remoteAcpAgent)

    const { container } = render(<ChatModelPicker />, { wrapper: TestWrapper })

    expect(container.firstChild).toBeNull()
    expect(screen.queryByText('GPT-4')).toBeNull()
  })

  it('renders nothing when the selected agent is managed-acp', () => {
    setupWithAgent(managedAcpAgent)

    const { container } = render(<ChatModelPicker />, { wrapper: TestWrapper })

    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when the selected agent is managed-http, which picks its own model', () => {
    setupWithAgent(managedHttpAgent)

    const { container } = render(<ChatModelPicker />, { wrapper: TestWrapper })

    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when the agent is built-in but no models are configured', () => {
    setupWithAgent(builtInAgent, [])

    const { container } = render(<ChatModelPicker />, { wrapper: TestWrapper })

    expect(container.firstChild).toBeNull()
  })

  it('follows the live available-model list when a provider is hidden', () => {
    const otari = createMockModel({
      id: 'otari-model',
      name: 'Otari model',
      provider: 'otari',
      url: 'https://otari.example/api/v1',
    })
    setupWithAgent(builtInAgent, [otari, gpt4])
    render(<ChatModelPicker embedded />, { wrapper: TestWrapper })
    expect(screen.getByText('Otari model')).toBeInTheDocument()

    act(() => useChatStore.getState().setModels([gpt4]))
    expect(screen.queryByText('Otari model')).toBeNull()
    expect(screen.getByText('GPT-4')).toBeInTheDocument()
    expect(useChatStore.getState().sessions.get('thread-1')?.selectedModel.id).toBe(gpt4.id)

    act(() => useChatStore.getState().setModels([]))
    expect(screen.queryByText('GPT-4')).toBeNull()
  })

  it('changes the selected model in the store on click', async () => {
    setupWithAgent(builtInAgent)

    render(<ChatModelPicker />, { wrapper: TestWrapper })

    await act(async () => {
      fireEvent.click(screen.getByText('GPT-4'))
    })

    const option = await screen.findByText('GPT-5')
    await act(async () => {
      fireEvent.click(option)
    })

    const session = useChatStore.getState().sessions.get('thread-1')
    expect(session?.selectedModel.id).toBe('model-2')
  })

  it('opens model creation over the current route', async () => {
    setupWithAgent(builtInAgent)
    render(
      <>
        <ChatModelPicker />
        <CreateRequestProbe />
      </>,
      { wrapper: TestWrapper },
    )

    const trigger = getModelTrigger()
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByText('Add Model'))

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('create-request')).toHaveTextContent('/|model')
  })

  it('opens model creation directly from the embedded header and closes its parent', () => {
    setupWithAgent(builtInAgent)
    const close = mock()
    render(
      <>
        <ChatModelPicker embedded onClose={close} />
        <CreateRequestProbe />
      </>,
      { wrapper: TestWrapper },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
    expect(close).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('create-request')).toHaveTextContent('/|model')
  })

  it('offers no Add Model when the org turns personal models off', async () => {
    await getDb().insert(orgPoliciesTable).values({ id: 'personal_models_allowed', value: 'false' })
    setupWithAgent(builtInAgent)
    render(<ChatModelPicker embedded />, { wrapper: TestWrapper })
    await act(async () => {
      await getClock().runAllAsync()
    })
    // The list is mounted, so the missing footer is the policy's doing.
    expect(screen.getByText('GPT-5')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add Model' })).toBeNull()
  })

  it('closes the mobile model drawer when opening creation', async () => {
    forceMobileViewport()
    setupWithAgent(builtInAgent)
    render(
      <>
        <ChatModelPicker />
        <CreateRequestProbe />
      </>,
      { wrapper: TestWrapper },
    )
    // Let the org policies settle, so Add Model is shown before the drawer opens.
    await act(async () => {
      await getClock().runAllAsync()
    })

    const trigger = getModelTrigger()
    fireEvent.click(trigger)
    expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull()
    fireEvent.click(await screen.findByText('Add Model'))

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('create-request')).toHaveTextContent('/|model')
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull()
  })
})
