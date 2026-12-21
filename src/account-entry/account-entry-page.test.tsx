/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { useSyncExternalStore, type ReactNode } from 'react'
import { Link, MemoryRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router'

import { useConfigStore } from '@/api/config-store'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { AuthGate } from '@/components/auth-gate'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { thunderboltCloudUrl } from '@/lib/constants'
import * as returningUserOnboarding from '@/lib/returning-user-onboarding'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { clearSessionEnded, markSessionEnded } from '@/lib/session-ended'
import { AccountEntryForm } from './account-entry-form'
import { AccountEntryPage } from './account-entry-page'
import { useAccountConnectionState } from './use-account-connection-state'

describe('AccountEntryPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  afterEach(() => {
    cleanup()
    restoreViewport()
    mock.restore()
  })

  describe('after the server ended the session', () => {
    afterEach(clearSessionEnded)

    const renderPage = () =>
      render(
        <MemoryRouter>
          <AccountEntryPage />
        </MemoryRouter>,
        { wrapper: createTestProvider() },
      )

    it('says the session ended and names the account', () => {
      markSessionEnded('ada@example.com')
      renderPage()
      expect(screen.getByRole('heading', { name: 'Your session ended' })).toBeVisible()
      expect(screen.getByRole('textbox', { name: 'Email' })).toHaveAccessibleDescription(
        'You were signed in as ada@example.com. Sign in again to keep syncing. Your chats on this device are still here.',
      )
    })

    it('says the session ended when the account is unknown', () => {
      markSessionEnded()
      renderPage()
      expect(screen.getByRole('heading', { name: 'Your session ended' })).toBeVisible()
      expect(screen.getByText('Sign in again to keep syncing. Your chats on this device are still here.')).toBeVisible()
    })

    it('stays a plain sign-in without a note', () => {
      renderPage()
      expect(screen.getByRole('heading', { name: 'Continue with email' })).toBeVisible()
      expect(screen.queryByText(/Sign in again to keep syncing/)).toBeNull()
    })

    it('leaves onboarding without the note', () => {
      markSessionEnded('ada@example.com')
      const OnboardingForm = () => (
        <AccountEntryForm serverState={useAccountConnectionState()} onOwnAi={() => {}} explainEndedSession={false} />
      )
      render(
        <MemoryRouter>
          <OnboardingForm />
        </MemoryRouter>,
        { wrapper: createTestProvider() },
      )
      expect(screen.getByRole('heading', { name: 'Continue with email' })).toBeVisible()
      expect(screen.queryByText(/ada@example.com/)).toBeNull()
    })
  })

  it('hides the waitlist on an open signup server and shows it when admission is restricted', () => {
    const { config } = useConfigStore.getState()
    const { cloudUrl } = useLocalSettingsStore.getState()
    try {
      useLocalSettingsStore.setState({ cloudUrl: 'https://work.example.com/v1' })
      useConfigStore.setState({ config: { authMode: 'consumer', openSignupEnabled: true } })
      render(
        <MemoryRouter>
          <AccountEntryPage />
        </MemoryRouter>,
        { wrapper: createTestProvider() },
      )
      expect(screen.queryByText('Waitlist')).toBeNull()
      act(() => useConfigStore.setState({ config: { authMode: 'consumer', openSignupEnabled: false } }))
      expect(screen.getByText('Waitlist')).toBeVisible()
      act(() => useConfigStore.setState({ config: { authMode: 'consumer' } }))
      expect(screen.queryByText('Waitlist')).toBeNull()
      act(() => useLocalSettingsStore.setState({ cloudUrl: thunderboltCloudUrl }))
      expect(screen.getByText('Waitlist')).toBeVisible()
      act(() => useConfigStore.setState({ config: { authMode: 'saml' } }))
      expect(screen.queryByText('Waitlist')).toBeNull()
    } finally {
      cleanup()
      useConfigStore.setState({ config })
      useLocalSettingsStore.setState({ cloudUrl })
    }
  })

  it.each([undefined, 'joined', 'already_waitlisted', 'sign_in'])(
    'shows neutral instructions even if an older server returns %s',
    async (status) => {
      const Provider = createTestProvider({ mockResponse: { success: true, status, challengeToken: 'challenge' } })
      render(
        <MemoryRouter>
          <AccountEntryPage />
        </MemoryRouter>,
        { wrapper: Provider },
      )
      expect(screen.getByRole('textbox', { name: 'Email' })).toHaveFocus()
      expect(screen.queryByRole('button', { name: 'Use my own provider' })).not.toBeInTheDocument()
      fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: 'waiting@example.com' } })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Continue' })))
      expect(screen.getByText('Check your email')).toBeInTheDocument()
      expect(screen.queryByText('Waitlist')).toBeNull()
      expect(screen.queryByText(/You're (already )?on the waitlist/)).not.toBeInTheDocument()
      expect(screen.queryByText('waiting@example.com')).not.toBeInTheDocument()
      expect(screen.queryByText(/with your next steps/)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Use another email' })).not.toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: /If you received a code/ })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
      expect(screen.getByRole('textbox', { name: 'Email' })).toHaveValue('')
      expect(screen.getByRole('textbox', { name: 'Email' })).toHaveFocus()
    },
  )

  it('centers the mobile code entry directly below the email instructions', async () => {
    forceMobileViewport()
    const TestProvider = createTestProvider({
      mockResponse: { success: true, challengeToken: 'challenge-token' },
    })
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <TestProvider>
        <MemoryRouter>{children}</MemoryRouter>
      </TestProvider>
    )
    render(<AccountEntryPage />, { wrapper: Wrapper })

    fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: 'test@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByText(/If you received a code/).parentElement).toHaveClass('flex', 'flex-col', 'gap-4')
    expect(screen.queryByRole('button', { name: 'Use my own provider' })).not.toBeInTheDocument()
    expect(
      screen.getByRole('textbox', { name: 'If you received a code to log in, enter it here:' }),
    ).toBeInTheDocument()
  })

  it('does not navigate again when post-sign-in work finishes after the session redirect', async () => {
    const onboarding = Promise.withResolvers<void>()
    const markOnboarded = spyOn(returningUserOnboarding, 'markOnboardedForReturningUser').mockImplementation(
      () => onboarding.promise,
    )
    const user = { id: 'returning-user', email: 'test@example.com', isNew: false }
    const authClient = createMockAuthClient({
      signInEmailOtp: async () => ({ data: { user }, error: null }),
    })
    const session = { current: authClient.useSession() }
    const listeners = new Set<() => void>()
    const subscribe = (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const useSession = () => useSyncExternalStore(subscribe, () => session.current)
    authClient.useSession = useSession
    const TestProvider = createTestProvider({
      authClient,
      mockResponse: { success: true, challengeToken: 'challenge-token' },
    })
    const LocationProbe = () => <p data-testid="location">{useLocation().pathname}</p>
    render(
      <TestProvider>
        <MemoryRouter initialEntries={['/sign-in']}>
          <LocationProbe />
          <Routes>
            <Route element={<AuthGate require="unauthenticated" />}>
              <Route path="sign-in" element={<AccountEntryPage />} />
            </Route>
            <Route element={<AuthGate require="authenticated" />}>
              <Route path="/" element={<Outlet />}>
                <Route index element={<Navigate to="/chats/new" replace />} />
                <Route path="chats/:chatThreadId" element={<Link to="/projects">Projects</Link>} />
                <Route path="projects" element={<p>Project content</p>} />
              </Route>
            </Route>
          </Routes>
        </MemoryRouter>
      </TestProvider>,
    )
    fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: user.email } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    })
    await act(async () => {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '12345678' } })
    })
    expect(markOnboarded).toHaveBeenCalledTimes(1)

    await act(async () => {
      session.current = createMockAuthClient({ session: { user } }).useSession()
      listeners.forEach((listener) => listener())
    })

    expect(screen.getByTestId('location')).toHaveTextContent('/chats/new')
    fireEvent.click(screen.getByRole('link', { name: 'Projects' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/projects')
    await act(async () => onboarding.resolve())

    expect(screen.getByTestId('location')).toHaveTextContent('/projects')
    expect(screen.getByText('Project content')).toBeVisible()
  })
})
