/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildFetchOptions } from '@/contexts/auth-context'
import { getDevice } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { handleCredentialsInvalidIfNeeded, powersyncCredentialsInvalid } from '@/db/powersync/connector'
import { devicesTable } from '@/db/tables'
import { getAuthToken, setAuthToken } from '@/lib/auth-token'
import { createAuthenticatedClient, createClient } from '@/lib/http'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { getClock } from '@/testing-library'
import { eq } from 'drizzle-orm'
import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { takeUndeliveredCredentialsInvalid } from '@/lib/held-credentials-invalid'
import { clearCachedSession, setCachedSession } from '@/lib/session-cache'
import { getSessionEnded, markSessionEnded } from '@/lib/session-ended'
import { showSignInModalEvent, signInSuccessEvent } from './use-credential-events'
import { usePowerSyncCredentialsInvalidListener } from './use-powersync-credentials-invalid-listener'
import { getDb } from '@/db/database'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

const deviceId = 'test-device-id'
const authToken = 'test-auth-token'

const mockClearLocalData = mock(() => Promise.resolve())

// No createTestProvider here: its AuthProvider mounts a second copy of this hook with the real
// clearLocalData, which can call window.location.replace after its test has ended.
describe('usePowerSyncCredentialsInvalidListener', () => {
  let mockReplace: ReturnType<typeof spyOn>
  let originalSettings: ReturnType<typeof useLocalSettingsStore.getState>

  beforeAll(async () => {
    await setupTestDatabase()
    mockReplace = spyOn(window.location, 'replace').mockImplementation(() => undefined)
  })

  afterAll(async () => {
    mockReplace.mockRestore()
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    originalSettings = useLocalSettingsStore.getState()
    await resetTestDatabase()
    mockReplace.mockClear()
    mockClearLocalData.mockClear()
    localStorage.clear()
    useLocalSettingsStore.setState({ cloudUrl: 'https://server.example/v1', localMode: false, syncEnabled: false })
  })

  // Mirror the beforeEach cleanup so the last test's auth token can't leak into the next test file.
  afterEach(() => {
    localStorage.clear()
    useLocalSettingsStore.setState(originalSettings)
  })

  const setupAuthAndDevice = async (deviceOverrides?: { revokedAt?: string | null }) => {
    localStorage.setItem('thunderbolt_device_id', deviceId)
    setAuthToken(authToken)

    const db = getDb()
    const now = new Date().toISOString()
    await db.insert(devicesTable).values({
      id: deviceId,
      userId: 'user-1',
      name: 'Test Device',
      lastSeen: now,
      createdAt: now,
      revokedAt: deviceOverrides?.revokedAt ?? null,
    })
  }

  const dispatchCredentialsInvalid = (
    reason:
      | 'account_deleted'
      | 'device_revoked'
      | 'device_id_taken'
      | 'device_id_required'
      | 'session_expired'
      | 'sync_not_permitted',
  ) => {
    window.dispatchEvent(new CustomEvent(powersyncCredentialsInvalid, { detail: { reason } }))
  }

  describe('event-driven: powersyncCredentialsInvalid', () => {
    it('redirects to /account-deleted when reason is account_deleted', async () => {
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('account_deleted')
      })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockClearLocalData).toHaveBeenCalled()
      expect(mockReplace).toHaveBeenCalledWith('/account-deleted')
    })

    it('clears local data and redirects to /device-revoked when reason is device_revoked', async () => {
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('device_revoked')
      })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockClearLocalData).toHaveBeenCalledTimes(1)
      expect(mockReplace).toHaveBeenCalledWith('/device-revoked')
    })

    it('redirects to / when reason is device_id_taken', async () => {
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('device_id_taken')
      })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockReplace).toHaveBeenCalledWith('/')
    })

    it('redirects to / when reason is device_id_required', async () => {
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('device_id_required')
      })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockReplace).toHaveBeenCalledWith('/')
    })

    it('dispatches showSignInModalEvent and clears auth token when reason is session_expired', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(signInModalListener).toHaveBeenCalled()
      expect(getAuthToken()).toBeNull()
      expect(mockClearLocalData).not.toHaveBeenCalled()
      expect(mockReplace).not.toHaveBeenCalled()

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it('records that the session ended, naming the cached account', () => {
      setAuthToken(authToken)
      setCachedSession({
        user: { id: 'user-1', email: 'ada@example.com', isAnonymous: false },
        session: { token: authToken },
      })
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toEqual({ reason: 'session_expired', email: 'ada@example.com' })
    })

    it('names the account when a null session cleared the cache before the 401 arrived', () => {
      setAuthToken(authToken)
      setCachedSession({
        user: { id: 'user-1', email: 'ada@example.com', isAnonymous: false },
        session: { token: authToken },
      })
      clearCachedSession()
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toEqual({ reason: 'session_expired', email: 'ada@example.com' })
    })

    it('names the account of a cache from an earlier launch that a null session cleared', () => {
      setAuthToken('earlier-launch-token')
      // Written by an earlier launch, so this one only reads it when it clears it.
      localStorage.setItem(
        'thunderbolt_session_cache',
        JSON.stringify({
          user: { id: 'user-1', email: 'grace@example.com' },
          session: { token: 'earlier-launch-token' },
        }),
      )
      clearCachedSession()
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toEqual({ reason: 'session_expired', email: 'grace@example.com' })
    })

    it('never names the account a cache still held for the previous token', () => {
      setAuthToken('older-token')
      setCachedSession({ user: { id: 'user-a', email: 'a@example.com' }, session: { token: 'older-token' } })
      setAuthToken(authToken)
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toEqual({ reason: 'session_expired' })
    })

    it('never names the account an older token was cached for', () => {
      setAuthToken('older-token')
      setCachedSession({ user: { id: 'user-a', email: 'a@example.com' }, session: { token: 'older-token' } })
      clearCachedSession()
      setAuthToken(authToken)
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toEqual({ reason: 'session_expired' })
    })

    it('records no ended session for an anonymous account whose cache a null session cleared', () => {
      setAuthToken(authToken)
      setCachedSession({ user: { id: 'anon', isAnonymous: true }, session: { token: authToken } })
      clearCachedSession()
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toBeNull()
    })

    it('keeps the note the boot check already wrote', () => {
      setAuthToken(authToken)
      markSessionEnded('ada@example.com')
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toEqual({ reason: 'session_expired', email: 'ada@example.com' })
      expect(getAuthToken()).toBeNull()
    })

    it('records no ended session when no token was stored (another tab signed out)', () => {
      setCachedSession({ user: { id: 'user-1', email: 'ada@example.com' } })
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toBeNull()
    })

    it('records no ended session for an anonymous session', () => {
      setAuthToken(authToken)
      setCachedSession({
        user: { id: 'anon', email: 'x@anonymous.placeholder.invalid', isAnonymous: true },
        session: { token: authToken },
      })
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(getSessionEnded()).toBeNull()
    })

    it('records no ended session when the device is revoked', async () => {
      setAuthToken(authToken)
      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('device_revoked')
      })
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(getSessionEnded()).toBeNull()
    })

    it('handles a session rejection that arrived before the listener mounted', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)

      // The keyless boot probe is answered while the app is still starting, with nothing listening yet.
      handleCredentialsInvalidIfNeeded(401, {})
      expect(signInModalListener).not.toHaveBeenCalled()

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      expect(signInModalListener).toHaveBeenCalledTimes(1)
      expect(getAuthToken()).toBeNull()

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it('does not replay a session rejection after another tab signed in while this one was loading', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)

      // The keyless boot probe is refused under the expired session while the app is still starting,
      // and another tab signs in before the listener mounts. Replaying the rejection would clear
      // the token both tabs now share.
      handleCredentialsInvalidIfNeeded(401, {})
      setAuthToken('token-from-another-tab')

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      expect(signInModalListener).not.toHaveBeenCalled()
      expect(getAuthToken()).toBe('token-from-another-tab')

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it('does not replay a rejection the listener already handled when it mounts again', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)
      const options = { clearLocalData: mockClearLocalData }
      const first = renderHook(() => usePowerSyncCredentialsInvalidListener(options), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        handleCredentialsInvalidIfNeeded(401, {})
      })
      first.unmount()
      renderHook(() => usePowerSyncCredentialsInvalidListener(options), { wrapper: createQueryTestWrapper() })

      expect(signInModalListener).toHaveBeenCalledTimes(1)
      expect(takeUndeliveredCredentialsInvalid()).toBeNull()

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it('asks the session check once on session_expired, so a revoked device can still find out', async () => {
      const requestedUrls: string[] = []
      const httpClient = createClient({
        prefixUrl: 'http://test-api.local',
        fetch: async (input) => {
          requestedUrls.push(input instanceof Request ? input.url : String(input))
          return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } })
        },
      })

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper({ httpClient }),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(requestedUrls).toEqual(['http://test-api.local/api/auth/get-session'])
    })

    it('resets a revoked device whose refused session a Better Auth request found first', async () => {
      setAuthToken(authToken)
      const httpClient = createAuthenticatedClient('https://server.example/v1', getAuthToken, {
        fetch: async () => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 }),
      })

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper({ httpClient }),
      })

      const options = buildFetchOptions('web')
      const request = {
        url: 'https://server.example/v1/api/auth/passkey/list-user-passkeys',
        headers: new Headers({ Authorization: `Bearer ${authToken}` }),
      }
      options.onRequest(request)
      act(() => {
        options.onError({ request, response: new Response(null, { status: 401 }) })
      })
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(getAuthToken()).toBeNull()
      expect(mockClearLocalData).toHaveBeenCalledTimes(1)
      expect(mockReplace).toHaveBeenCalledWith('/device-revoked')
    })

    it('does not re-dispatch showSignInModalEvent for repeated session_expired events', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })
      const callCountAfterFirst = signInModalListener.mock.calls.length

      act(() => {
        dispatchCredentialsInvalid('session_expired')
        dispatchCredentialsInvalid('session_expired')
      })

      expect(signInModalListener.mock.calls.length).toBe(callCountAfterFirst)

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it('re-dispatches showSignInModalEvent after signInSuccess resets the dedup ref', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })
      const callCountAfterFirst = signInModalListener.mock.calls.length

      act(() => {
        window.dispatchEvent(new CustomEvent(signInSuccessEvent))
      })
      setAuthToken(authToken)
      act(() => {
        dispatchCredentialsInvalid('session_expired')
      })

      expect(signInModalListener.mock.calls.length).toBeGreaterThan(callCountAfterFirst)

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it('does not dispatch showSignInModalEvent when device_revoked has already fired', () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('device_revoked')
        dispatchCredentialsInvalid('session_expired')
      })

      expect(signInModalListener).not.toHaveBeenCalled()
      expect(getAuthToken()).toBe(authToken)

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })

    it("calls setSyncEnabled(false) when reason is 'sync_not_permitted' and does NOT clear data or dispatch modals", () => {
      setAuthToken(authToken)
      const signInModalListener = mock()
      window.addEventListener(showSignInModalEvent, signInModalListener)
      useLocalSettingsStore.setState({ syncEnabled: true })

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      act(() => {
        dispatchCredentialsInvalid('sync_not_permitted')
      })

      expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
      expect(getAuthToken()).toBe(authToken)
      expect(mockClearLocalData).not.toHaveBeenCalled()
      expect(mockReplace).not.toHaveBeenCalled()
      expect(signInModalListener).not.toHaveBeenCalled()

      window.removeEventListener(showSignInModalEvent, signInModalListener)
    })
  })

  describe('device table: revoked', () => {
    it('clears local data and redirects to /device-revoked when device has revokedAt', async () => {
      const revokedAt = new Date().toISOString()
      await setupAuthAndDevice({ revokedAt })

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), {
        wrapper: createQueryTestWrapper(),
      })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockClearLocalData).toHaveBeenCalledTimes(1)
      expect(mockReplace).toHaveBeenCalledWith('/device-revoked')
    })
  })

  describe('device table: missing after having device', () => {
    it('redirects to /account-deleted when device disappears after being present', async () => {
      await setupAuthAndDevice()
      const db = getDb()
      const wrapper = createQueryTestWrapper()

      renderHook(() => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }), { wrapper })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(await getDevice(db, deviceId)).not.toBeNull()

      await db.delete(devicesTable).where(eq(devicesTable.id, deviceId))
      await wrapper.queryClient.invalidateQueries({ queryKey: ['devices', deviceId] })

      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(mockReplace).toHaveBeenCalledTimes(1)
      expect(mockReplace).toHaveBeenCalledWith('/account-deleted')
    })
  })

  describe('cleanup', () => {
    it('removes event listener on unmount', () => {
      const addSpy = spyOn(window, 'addEventListener')
      const removeSpy = spyOn(window, 'removeEventListener')

      const { unmount } = renderHook(
        () => usePowerSyncCredentialsInvalidListener({ clearLocalData: mockClearLocalData }),
        {
          wrapper: createQueryTestWrapper(),
        },
      )

      expect(addSpy).toHaveBeenCalledWith(powersyncCredentialsInvalid, expect.any(Function))

      unmount()

      expect(removeSpy).toHaveBeenCalledWith(powersyncCredentialsInvalid, expect.any(Function))

      addSpy.mockRestore()
      removeSpy.mockRestore()
    })
  })
})
