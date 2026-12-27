/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { useConfigStore } from '@/api/config-store'
import { createMockHttpClient } from '@/test-utils/http-client'
import type { FormEvent } from 'react'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { thunderboltCloudUrl } from '@/lib/constants'
import { normalizeServerUrl, ServerVersionUnsupportedError } from '@/lib/server-connection'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { useAccountConnectionState } from '@/account-entry/use-account-connection-state'

const submitEvent = { preventDefault() {} } as FormEvent

describe('useAccountConnectionState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(() => {
    useLocalSettingsStore.setState({ cloudUrl: '', localMode: true, serverHasAuthenticated: false, syncEnabled: false })
  })

  it('uses an existing enterprise server without exposing a server selector or switching to Cloud', async () => {
    useLocalSettingsStore.setState({ cloudUrl: 'https://work.example.com/v1', serverHasAuthenticated: true })
    const connect = mock(async () => {})
    const httpClient = createMockHttpClient({ success: true, status: 'sign_in', challengeToken: 'challenge' })
    const post = spyOn(httpClient, 'post')
    const { result } = renderHook(() => useAccountConnectionState(connect), {
      wrapper: createTestProvider({ httpClient }),
    })
    act(() => result.current.waitlist.actions.setEmail('person@work.example.com'))
    await act(() => result.current.waitlist.actions.handleSubmit(submitEvent))
    expect(connect).not.toHaveBeenCalled()
    expect(post).toHaveBeenCalledWith('waitlist/join', {
      json: { email: 'person@work.example.com' },
      signal: expect.any(AbortSignal),
      timeout: 15_000,
    })
    act(() => result.current.leaveSignIn())
    expect(useLocalSettingsStore.getState().cloudUrl).toBe('https://work.example.com/v1')
  })

  it('uses an already configured SSO server without sending an email code', async () => {
    const originalConfig = useConfigStore.getState().config
    const assign = spyOn(window.location, 'assign').mockImplementation(() => {})
    useLocalSettingsStore.setState({ cloudUrl: 'https://work.example.com/v1' })
    useConfigStore.setState({ config: { authMode: 'oidc' } })
    const httpClient = createMockHttpClient()
    const post = spyOn(httpClient, 'post')
    try {
      const { result } = renderHook(() => useAccountConnectionState(), { wrapper: createTestProvider({ httpClient }) })
      act(() => result.current.waitlist.actions.setEmail('person@work.example.com'))
      await act(() => result.current.waitlist.actions.handleSubmit(submitEvent))
      expect(assign).toHaveBeenCalledWith('/sso-redirect')
      expect(post).not.toHaveBeenCalled()
    } finally {
      assign.mockRestore()
      useConfigStore.setState({ config: originalConfig })
    }
  })

  it('aborts Cloud validation when the form unmounts', async () => {
    const pending = Promise.withResolvers<void>()
    const connect = mock((_url: string, _client?: unknown, _signal?: AbortSignal) => pending.promise)
    const { result, unmount } = renderHook(() => useAccountConnectionState(connect), { wrapper: createTestProvider() })
    act(() => result.current.waitlist.actions.setEmail('person@example.com'))
    let submission: Promise<void>
    act(() => {
      submission = result.current.waitlist.actions.handleSubmit(submitEvent)
    })
    const signal = connect.mock.calls[0]?.[2]
    unmount()
    expect(signal?.aborted).toBe(true)
    await act(async () => {
      pending.resolve()
      await submission!
    })
    expect(useLocalSettingsStore.getState().cloudUrl).toBe('')
  })

  it.each([new Error('Offline'), new ServerVersionUnsupportedError()])(
    'keeps the Cloud form retryable after validation fails: %s',
    async (error) => {
      const connect = mock(async () => {
        throw error
      })
      const httpClient = createMockHttpClient()
      const post = spyOn(httpClient, 'post')
      const { result } = renderHook(() => useAccountConnectionState(connect), {
        wrapper: createTestProvider({ httpClient }),
      })
      act(() => result.current.waitlist.actions.setEmail('person@example.com'))
      await act(() => result.current.waitlist.actions.handleSubmit(submitEvent))
      expect(connect).toHaveBeenCalledWith(normalizeServerUrl(thunderboltCloudUrl), undefined, expect.any(AbortSignal))
      expect(post).not.toHaveBeenCalled()
      expect(result.current.error).toContain(
        error instanceof ServerVersionUnsupportedError ? 'Update Thunderbolt' : "Couldn't connect",
      )
      expect(result.current.waitlist.state.email).toBe('person@example.com')
      expect(result.current.waitlist.state.status).toBe('idle')
      expect(result.current.isBusy).toBe(false)
    },
  )

  it.each([{ success: true, challengeToken: 'challenge' }, { success: true }])(
    'returns to email and can leave an unclaimed server after response %j',
    async (mockResponse) => {
      useLocalSettingsStore.setState({ cloudUrl: thunderboltCloudUrl })
      const { result } = renderHook(() => useAccountConnectionState(), {
        wrapper: createTestProvider({ mockResponse }),
      })
      act(() => result.current.waitlist.actions.setEmail('person@example.com'))
      await act(() => result.current.waitlist.actions.handleSubmit(submitEvent))
      expect(result.current.canGoBack).toBe(true)
      act(() => expect(result.current.goBack()).toBe(true))
      expect(result.current.waitlist.state.status).toBe('idle')
      expect(result.current.goBack()).toBe(false)
      act(() => result.current.leaveSignIn())
      expect(useLocalSettingsStore.getState().cloudUrl).toBe('')
    },
  )

  it('prevents leaving while the account check before OTP verification is pending', async () => {
    useLocalSettingsStore.setState({ cloudUrl: thunderboltCloudUrl })
    const pendingSession =
      Promise.withResolvers<Awaited<ReturnType<ReturnType<typeof createMockAuthClient>['getSession']>>>()
    const authClient = createMockAuthClient()
    authClient.getSession = mock(() => pendingSession.promise)
    const { result } = renderHook(() => useAccountConnectionState(), { wrapper: createTestProvider({ authClient }) })
    act(() => {
      void result.current.waitlist.actions.handleOtpComplete('12345678')
    })
    expect(result.current.isBusy).toBe(true)
    expect(result.current.goBack()).toBe(true)
    act(() => result.current.leaveSignIn())
    expect(useLocalSettingsStore.getState().cloudUrl).toBe(thunderboltCloudUrl)
    await act(async () => pendingSession.resolve({ data: null, error: null }))
  })
})
