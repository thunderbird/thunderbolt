/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { showSignInModalEvent } from '@/hooks/use-credential-events'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { clearAllKeys, generateAK, mintDEK, storeAK, storeDEK } from '@/crypto'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { createMockHttpClient } from '@/test-utils/http-client'
import * as encryption from '@/db/encryption'
import { SignInModalProvider } from './sign-in-modal-context'

const user = { id: 'sync-user', name: 'Sync User', email: 'sync@example.com', isAnonymous: false }
const renderSession = (sessionUser: typeof user | null = user) =>
  render(
    <SignInModalProvider>
      <p>Workspace</p>
    </SignInModalProvider>,
    {
      wrapper: createTestProvider({
        httpClient: createMockHttpClient(null),
        authClient: createMockAuthClient({ session: sessionUser ? { user: sessionUser } : null }),
      }),
    },
  )

describe('automatic sync after account connection', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await clearAllKeys()
    useLocalSettingsStore.setState({ syncEnabled: false, syncSetupPending: false })
  })
  afterEach(async () => {
    cleanup()
    await clearAllKeys()
    useLocalSettingsStore.setState({ syncEnabled: false, syncSetupPending: false })
  })

  it('offers encryption setup for a successful sign-in outside the modal', async () => {
    useLocalSettingsStore.setState({ syncSetupPending: true })
    await act(async () => {
      renderSession()
    })
    await act(async () => getClock().runAllAsync())
    expect(screen.getByRole('dialog', { name: 'Set up encrypted sync' })).toBeInTheDocument()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
    expect(useLocalSettingsStore.getState().syncSetupPending).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
  })

  it('enables sync immediately for an already trusted device', async () => {
    const ak = await generateAK()
    await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
    await storeDEK('0', (await mintDEK(ak, '0')).wrappedKey)
    useLocalSettingsStore.setState({ syncSetupPending: true })
    await act(async () => {
      renderSession()
    })
    await act(async () => getClock().runAllAsync())
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)
    expect(useLocalSettingsStore.getState().syncSetupPending).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('preserves an explicit opt-out on a normal reload', async () => {
    await act(async () => {
      renderSession()
    })
    await act(async () => getClock().runAllAsync())
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([null, { ...user, isAnonymous: true }])('waits for a named authenticated account', async (sessionUser) => {
    useLocalSettingsStore.setState({ syncSetupPending: true })
    await act(async () => {
      renderSession(sessionUser)
    })
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
    expect(useLocalSettingsStore.getState().syncSetupPending).toBe(true)
    expect(screen.getByRole('status', { name: 'Preparing sync setup' })).toBeInTheDocument()
  })

  it('offers retry on a failed lookup and lets the user defer setup without enabling sync', async () => {
    const refetch = mock(async () => {})
    const authClient = createMockAuthClient()
    const session = authClient.useSession()
    spyOn(authClient, 'useSession').mockReturnValue({
      ...session,
      error: { status: 503, statusText: 'Unavailable', message: 'Unavailable', name: 'BetterFetchError', error: null },
      refetch,
    })
    useLocalSettingsStore.setState({ syncSetupPending: true })
    render(<SignInModalProvider>Workspace</SignInModalProvider>, {
      wrapper: createTestProvider({ authClient, httpClient: createMockHttpClient(null) }),
    })
    expect(screen.getByRole('heading', { name: "Couldn't load your account" })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(refetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByTestId('sync-setup-backdrop')).toBeNull()
    expect(useLocalSettingsStore.getState().syncSetupPending).toBe(false)
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
  })

  it('does not block the app indefinitely when no named session arrives', async () => {
    useLocalSettingsStore.setState({ syncSetupPending: true })
    renderSession(null)
    await act(async () => {
      await getClock().tickAsync(15_000)
    })
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(useLocalSettingsStore.getState().syncSetupPending).toBe(false)
  })

  it('lets an expired session interrupt setup so the user can sign in again', async () => {
    useLocalSettingsStore.setState({ syncSetupPending: true })
    await act(async () => {
      renderSession()
    })
    await act(async () => getClock().runAllAsync())
    expect(screen.getByRole('dialog', { name: 'Set up encrypted sync' })).toBeVisible()
    act(() => {
      window.dispatchEvent(new CustomEvent(showSignInModalEvent))
    })
    await act(async () => getClock().runAllAsync())
    expect(screen.queryByTestId('sync-setup-backdrop')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Continue with email' })).toBeVisible()
  })

  it('abandons a key-store check when its session surface unmounts', async () => {
    const pending = Promise.withResolvers<boolean>()
    const check = spyOn(encryption, 'needsSyncSetupWizard').mockImplementation(() => pending.promise)
    try {
      useLocalSettingsStore.setState({ syncSetupPending: true })
      const { unmount } = renderSession()
      unmount()
      await act(async () => pending.resolve(false))
      expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
    } finally {
      check.mockRestore()
    }
  })

  it('holds one covered wizard frame until key readiness resolves', async () => {
    const pending = Promise.withResolvers<boolean>()
    const check = spyOn(encryption, 'needsSyncSetupWizard').mockImplementation(() => pending.promise)
    try {
      useLocalSettingsStore.setState({ syncSetupPending: true })
      renderSession()
      expect(screen.getByTestId('sync-setup-backdrop')).toBeInTheDocument()
      expect(screen.getByRole('dialog', { name: 'Set up encrypted sync' })).toBeInTheDocument()
      expect(screen.getByRole('status', { name: 'Preparing sync setup' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Set up sync' })).toBeNull()

      await act(async () => pending.resolve(true))
      expect(screen.getByRole('heading', { name: 'Set up sync' })).toBeInTheDocument()
      expect(screen.queryByRole('status', { name: 'Preparing sync setup' })).toBeNull()
      expect(screen.getByTestId('sync-setup-backdrop')).toBeInTheDocument()
    } finally {
      check.mockRestore()
    }
  })
})
