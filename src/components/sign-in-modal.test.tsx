/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useConfigStore } from '@/api/config-store'
import * as passkeys from '@/lib/passkey'
import { thunderboltCloudUrl } from '@/lib/constants'
import type { ConsoleSpies } from '@/test-utils/console-spies'
import { setupConsoleSpy } from '@/test-utils/console-spies'
import { createTestProvider } from '@/test-utils/test-provider'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createSpyHttpClient, jsonResponse } from '@/test-utils/http-client-spy'
import type { HttpClient } from '@/lib/http'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'

import { SignInModal } from './sign-in-modal'

const challengeToken = 'test-challenge-token'
const waitlistResponse = { success: true, challengeToken }
const originalConfig = useConfigStore.getState().config

describe('SignInModal', () => {
  let consoleSpies: ConsoleSpies
  let mockOnOpenChange: ReturnType<typeof mock>
  let mockSignInEmailOtp: ReturnType<typeof mock>
  let mockHttpClient: HttpClient
  let mockFetchSpy: ReturnType<typeof mock>

  beforeAll(async () => {
    await setupTestDatabase()
    consoleSpies = setupConsoleSpy()
  })

  afterAll(async () => {
    await teardownTestDatabase()
    consoleSpies.restore()
  })

  beforeEach(() => {
    mockOnOpenChange = mock()
    mockSignInEmailOtp = mock(() => Promise.resolve({ error: null }))
    const { httpClient, fetchSpy } = createSpyHttpClient(undefined, waitlistResponse)
    mockHttpClient = httpClient
    mockFetchSpy = fetchSpy
    // Pin `cloudUrl` to a localhost value so the post-submit assertion in
    // `shows sent state after successful submission` is deterministic. The
    // store *defaults* to localhost, but `VITE_THUNDERBOLT_CLOUD_URL`
    // overrides that default in CI — leaving the test order-dependent
    // under `--randomize`. See THU-561.
    useLocalSettingsStore.setState({
      cloudUrl: 'http://localhost:8000/v1',
      localMode: false,
      serverHasAuthenticated: true,
    })
  })

  afterEach(async () => {
    useConfigStore.setState({ config: originalConfig })
    cleanup()
    await resetTestDatabase()
    mockOnOpenChange.mockClear()
  })

  const renderModal = (
    props: Partial<{ open: boolean; onOpenChange: (open: boolean) => void }> = {},
    httpClient?: HttpClient,
  ) => {
    const authClient = createMockAuthClient({
      signInEmailOtp: mockSignInEmailOtp,
    })
    return render(<SignInModal open={true} onOpenChange={mockOnOpenChange} {...props} />, {
      wrapper: createTestProvider({ authClient, httpClient: httpClient ?? mockHttpClient }),
    })
  }

  /** Wait for the modal to render and return the email input */
  const waitForModal = async () => {
    const input = await screen.findByPlaceholderText('Email')
    return input
  }

  describe('rendering', () => {
    it('offers passkeys when a configured self-hosted server and the runtime support them', async () => {
      useLocalSettingsStore.setState({ cloudUrl: 'https://chosen.example/v1' })
      const available = spyOn(passkeys, 'usePasskeyAvailable').mockReturnValue(true)
      try {
        renderModal()
        expect(await screen.findByRole('button', { name: 'Sign in with passkey' })).toBeVisible()
      } finally {
        available.mockRestore()
      }
    })

    it('offers organization sign-in for a server that advertises SSO', async () => {
      useConfigStore.setState({ config: { authMode: 'oidc' } })
      renderModal()
      expect(await screen.findByRole('button', { name: 'Continue with organization' })).toBeInTheDocument()
      expect(screen.queryByPlaceholderText('Email')).not.toBeInTheDocument()
    })

    it('shows the onboarding email form without the provider choice in standalone mode', async () => {
      useLocalSettingsStore.setState({ cloudUrl: '' })
      renderModal()
      expect(await screen.findByRole('heading', { name: 'Continue with email' })).toBeInTheDocument()
      expect(screen.queryByRole('combobox', { name: 'Server' })).not.toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Email' })).toHaveAccessibleDescription(
        'Sign in to use built-in models and sync your chats.',
      )
      expect(screen.queryByRole('button', { name: 'Use my own provider' })).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Thunderbolt server address')).not.toBeInTheDocument()
      expect(screen.queryByRole('radio', { name: 'Without an account' })).not.toBeInTheDocument()
      expect(mockFetchSpy.mock.calls.some(([request]) => (request as Request).url.includes('waitlist/join'))).toBe(
        false,
      )
    })

    it('uses the waitlist for a selected Cloud server before the first sign-in', async () => {
      useLocalSettingsStore.setState({ cloudUrl: thunderboltCloudUrl, localMode: true })
      renderModal()
      expect(await screen.findByText('Continue with email')).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Email' })).toBeInTheDocument()
      expect(screen.getByPlaceholderText('Email')).toBeInTheDocument()
      expect(mockFetchSpy.mock.calls.some(([request]) => (request as Request).url.includes('waitlist/join'))).toBe(
        false,
      )
    })

    it('renders when open', async () => {
      renderModal({ open: true })
      expect(await screen.findByText('Continue with email')).toBeInTheDocument()
    })

    it('does not render content when closed', () => {
      renderModal({ open: false })
      expect(screen.queryByText('Continue with email')).not.toBeInTheDocument()
    })

    it('does not display feature-selling cards (simple sign-in modal)', async () => {
      renderModal()
      await waitForModal()
      expect(screen.queryByText('Access more powerful AI models')).not.toBeInTheDocument()
      expect(screen.queryByText('Sync chats between devices')).not.toBeInTheDocument()
    })

    it('displays email input placeholder', async () => {
      renderModal()
      expect(await screen.findByPlaceholderText('Email')).toBeInTheDocument()
    })

    it('displays send button', async () => {
      renderModal()
      await waitForModal()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument()
    })
  })

  describe('email input', () => {
    it('updates email value on change', async () => {
      renderModal()
      const input = await waitForModal()

      fireEvent.change(input, { target: { value: 'test@example.com' } })

      expect(input).toHaveValue('test@example.com')
    })

    it('disables submit button when email is empty', async () => {
      renderModal()
      await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      expect(button).toBeDisabled()
    })

    it('enables submit button when email has value', async () => {
      renderModal()
      const input = await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      fireEvent.change(input, { target: { value: 'test@example.com' } })

      expect(button).not.toBeDisabled()
    })

    it('disables submit button when email is only whitespace', async () => {
      renderModal()
      const input = await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      fireEvent.change(input, { target: { value: '   ' } })

      expect(button).toBeDisabled()
    })

    it('disables submit button when email format is invalid', async () => {
      renderModal()
      const input = await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      fireEvent.change(input, { target: { value: 'not-an-email' } })

      expect(button).toBeDisabled()
    })

    it('enables submit button when email format is valid', async () => {
      renderModal()
      const input = await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      fireEvent.change(input, { target: { value: 'valid@email.com' } })

      expect(button).not.toBeDisabled()
    })
  })

  describe('form submission', () => {
    it('calls waitlist/join endpoint with trimmed email', async () => {
      renderModal()

      const input = await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      fireEvent.change(input, { target: { value: '  test@example.com  ' } })
      fireEvent.click(button)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // The AuthProvider's startup session check shares the spy.
      const requests = mockFetchSpy.mock.calls
        .map((call) => call[0] as Request)
        .filter((request) => !request.url.includes('api/auth/get-session'))
      expect(requests).toHaveLength(1)
      const [request] = requests
      expect(request.url).toContain('waitlist/join')
      const body = await request.clone().json()
      expect(body).toEqual({ email: 'test@example.com' })
    })

    it('shows loading state while sending', async () => {
      let resolveRequest!: () => void
      const { httpClient: pendingHttpClient } = createSpyHttpClient(
        () =>
          new Promise<Response>((resolve) => {
            resolveRequest = () => resolve(jsonResponse(waitlistResponse))
          }),
      )

      renderModal({}, pendingHttpClient)
      const input = await waitForModal()
      const button = screen.getByRole('button', { name: 'Continue' })

      fireEvent.change(input, { target: { value: 'test@example.com' } })
      fireEvent.click(button)

      await act(async () => {
        await getClock().tickAsync(0)
      })

      expect(screen.getByText('Sending…')).toBeInTheDocument()
      expect(input).toBeDisabled()

      // Resolve to clean up
      resolveRequest()
      await act(async () => {
        await getClock().runAllAsync()
      })
    })

    it('shows sent state after successful submission', async () => {
      renderModal()

      const input = await waitForModal()
      fireEvent.change(input, { target: { value: 'test@example.com' } })
      fireEvent.submit(input.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      expect(screen.getByText('Check your email')).toBeInTheDocument()
      expect(screen.queryByText(/localhost/)).not.toBeInTheDocument()
    })

    it('does not submit when email is empty', async () => {
      renderModal()
      const input = await waitForModal()
      const form = input.closest('form')!

      mockFetchSpy.mockClear()
      fireEvent.submit(form)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      expect(mockFetchSpy.mock.calls.some(([request]) => (request as Request).url.includes('waitlist/join'))).toBe(
        false,
      )
    })
  })

  describe('error handling', () => {
    it('shows error message when API call fails', async () => {
      const { httpClient: errorHttpClient } = createSpyHttpClient(async () =>
        jsonResponse({ error: 'Bad request' }, 400),
      )

      renderModal({}, errorHttpClient)

      const input = await waitForModal()
      fireEvent.change(input, { target: { value: 'test@example.com' } })
      fireEvent.submit(input.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument()
    })

    it('shows error message when network request throws', async () => {
      const { httpClient: errorHttpClient } = createSpyHttpClient(async () => {
        throw new Error('Network error')
      })

      renderModal({}, errorHttpClient)

      const input = await waitForModal()
      fireEvent.change(input, { target: { value: 'test@example.com' } })
      fireEvent.submit(input.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument()
    })
  })

  describe('modal close behavior', () => {
    it('resets state when modal is closed', async () => {
      renderModal()
      const input = await waitForModal()

      // Enter email
      fireEvent.change(input, { target: { value: 'test@example.com' } })

      // Verify email is stored
      expect(input).toHaveValue('test@example.com')
    })

    it('calls onOpenChange when close button is clicked in sent state', async () => {
      renderModal()

      const input = await waitForModal()
      fireEvent.change(input, { target: { value: 'test@example.com' } })
      fireEvent.submit(input.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Close the account-entry modal
      const cancelButton = screen.getByRole('button', { name: 'Close' })
      fireEvent.click(cancelButton)

      expect(mockOnOpenChange).toHaveBeenCalledWith(false)
    })
  })

  describe('OTP verification', () => {
    it('shows OTP input after sending verification code', async () => {
      renderModal()

      const input = await waitForModal()
      fireEvent.change(input, { target: { value: 'test@example.com' } })
      fireEvent.submit(input.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Should show OTP input prompt
      expect(screen.getByText('If you received a code to log in, enter it here:')).toBeInTheDocument()
      expect(screen.getByRole('textbox')).toBeInTheDocument()
    })

    it('completes sign-in directly without a second welcome screen', async () => {
      renderModal()

      // Send verification code first
      const emailInput = await waitForModal()
      fireEvent.change(emailInput, { target: { value: 'test@example.com' } })
      fireEvent.submit(emailInput.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Enter the code
      const otpInput = screen.getByRole('textbox')
      fireEvent.change(otpInput, { target: { value: '12345678' } })

      await act(async () => {
        await getClock().tickAsync(100)
      })

      expect(mockOnOpenChange).toHaveBeenCalledWith(false)
      expect(screen.queryByText('Welcome!')).not.toBeInTheDocument()
    })

    it('shows error and clears OTP on verification failure', async () => {
      mockSignInEmailOtp.mockResolvedValue({
        error: { message: 'Invalid code' },
      })

      renderModal()

      // Send verification code first
      const emailInput = await waitForModal()
      fireEvent.change(emailInput, { target: { value: 'test@example.com' } })
      fireEvent.submit(emailInput.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Enter the code
      const otpInput = screen.getByRole('textbox')
      fireEvent.change(otpInput, { target: { value: '12345678' } })

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Should show error message
      expect(screen.getByText('Invalid code')).toBeInTheDocument()
    })

    it('calls signIn.emailOtp with correct email, OTP, and challenge token', async () => {
      renderModal()

      // Send verification code first
      const emailInput = await waitForModal()
      fireEvent.change(emailInput, { target: { value: 'test@example.com' } })
      fireEvent.submit(emailInput.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Enter the code
      const otpInput = screen.getByRole('textbox')
      fireEvent.change(otpInput, { target: { value: '12345678' } })

      await act(async () => {
        await getClock().tickAsync(100)
      })

      // Per-key: the call must carry the client-level headers too (Better Auth
      // replaces rather than merges them, and a missing X-App-Version means a
      // fail-closed 426 from the version gate).
      const call = mockSignInEmailOtp.mock.calls[0][0] as {
        email: string
        otp: string
        fetchOptions: { headers: Record<string, string> }
      }
      expect(call.email).toBe('test@example.com')
      expect(call.otp).toBe('12345678')
      expect(call.fetchOptions.headers['x-challenge-token']).toBe(challengeToken)
      expect(call.fetchOptions.headers).toHaveProperty('X-Client-Platform')
    })
  })

  describe('back button on OTP step', () => {
    it('returns to email step when back button is clicked', async () => {
      renderModal()

      const emailInput = await waitForModal()
      fireEvent.change(emailInput, { target: { value: 'test@example.com' } })
      fireEvent.submit(emailInput.closest('form')!)

      await act(async () => {
        await getClock().tickAsync(100)
      })

      expect(screen.getByText('If you received a code to log in, enter it here:')).toBeInTheDocument()
      expect(screen.getByRole('textbox')).toBeInTheDocument()

      const backButton = screen.getByRole('button', { name: 'Go back' })
      fireEvent.click(backButton)

      await act(async () => {})

      expect(screen.getByPlaceholderText('Email')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument()
      expect(screen.getByText('Continue with email')).toBeInTheDocument()
      expect(screen.queryByText('If you received a code to log in, enter it here:')).not.toBeInTheDocument()
    })
  })
})
