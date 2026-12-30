/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { CreateItemProvider, useCreateItem } from '@/components/create-item/context'
import { SignInModalProvider } from '@/contexts'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { clearSessionEnded, markSessionEnded } from '@/lib/session-ended'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { ChatModelSetup } from './chat-model-setup'

const Destination = () => {
  const location = useLocation()
  const { request } = useCreateItem()
  return <output>{JSON.stringify({ pathname: location.pathname, request: request?.kind })}</output>
}

const renderSetup = (authClient = createMockAuthClient()) => {
  const Provider = createTestProvider({ authClient })
  return render(
    <MemoryRouter initialEntries={['/chats/new']}>
      <SignInModalProvider>
        <CreateItemProvider>
          <ChatModelSetup />
          <Destination />
        </CreateItemProvider>
      </SignInModalProvider>
    </MemoryRouter>,
    { wrapper: Provider },
  )
}

beforeAll(setupTestDatabase)
afterEach(cleanup)
afterAll(teardownTestDatabase)

it('keeps the explanations in the help dialog and accessible on the setup buttons', () => {
  useLocalSettingsStore.setState({ cloudUrl: '' })
  renderSetup()
  expect(screen.getByRole('heading', { name: 'Connect your AI' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Use my own provider' })).toHaveAccessibleDescription(
    'No Thunderbolt account needed',
  )
  expect(screen.getByRole('button', { name: 'Continue with email Waitlist' })).toHaveAccessibleDescription(
    'Sign in with your email to use the built-in models.',
  )
  expect(screen.queryByText('No Thunderbolt account needed')).toBeNull()
  expect(screen.queryByText(/built-in models/)).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Learn more' }))
  expect(screen.getByRole('dialog', { name: 'Connect your AI' })).toHaveAccessibleDescription(
    /free to use without an account.*built-in models/,
  )
})

it('opens the connection aside without leaving chat', () => {
  renderSetup()
  fireEvent.click(screen.getByRole('button', { name: 'Use my own provider' }))
  expect(JSON.parse(screen.getByRole('status').textContent ?? '')).toEqual({
    pathname: '/chats/new',
    request: 'connection',
  })
})

it('offers only provider setup to a signed-in account', () => {
  renderSetup(createMockAuthClient({ session: { user: { id: 'test', email: 'test@example.com' } } }))
  expect(screen.queryByRole('button', { name: /Continue with email/ })).toBeNull()
  expect(screen.queryByText('Waitlist')).toBeNull()
  expect(screen.getByRole('button', { name: 'Use my own provider' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Learn more' }))
  expect(screen.getByRole('dialog', { name: 'Connect your AI' })).toHaveAccessibleDescription(/AI and search providers/)
  expect(screen.queryByText(/built-in models/)).toBeNull()
})

it('says the session ended, names the account and offers sign-in instead of the first-run pitch', () => {
  markSessionEnded('ada@example.com')
  try {
    renderSetup()
    expect(screen.getByRole('heading', { name: 'Your session ended' })).toBeVisible()
    expect(screen.getByText(/You were signed in as ada@example.com/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Use my own provider' })).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Connect your AI' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Continue with email/ })).toBeNull()
  } finally {
    clearSessionEnded()
  }
})

it('ignores a stale ended-session note once an account is signed in', () => {
  markSessionEnded('ada@example.com')
  try {
    renderSetup(createMockAuthClient({ session: { user: { id: 'test', email: 'test@example.com' } } }))
    expect(screen.getByRole('heading', { name: 'Connect your AI' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull()
  } finally {
    clearSessionEnded()
  }
})
