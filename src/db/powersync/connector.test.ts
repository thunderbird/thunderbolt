/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { clearAuthToken, clearDeviceId, invalidateAuthRequests, setAuthToken } from '@/lib/auth-token'
import { getClock } from '@/testing-library'
import { clearAllKeys, generateAK, getPrimaryKeyId, storeAK, storePrimaryKeyId } from '@/crypto'
import { resetCodecState } from '@/db/encryption'
import type { CommonPowerSyncDatabase } from '@powersync/web'
import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as adapterCache from '@/acp/adapter-cache'
import { bindLocalData, openLocalData, resetLocalDataOwnerForTests } from '@/lib/local-data-owner'
import { clearCachedSession, setCachedSession } from '@/lib/session-cache'
import * as platform from '@/lib/platform'
import { closeTestLocalData, openTestLocalData } from '@/test-utils/local-data'
import * as encryption from '@/services/encryption'
import { legacyKeyId } from '@shared/e2ee-types'
import { z } from 'zod'
import * as syncTracker from './sync-tracker'
import { isCreateOnlyWrite } from '@shared/sync/encryption/upload-encoder'
import { modelConnectionMigrationMetadataPrefix, providerConnectionMigrationMetadata } from '@shared/sync/crud-metadata'
import { handleCredentialsInvalidIfNeeded, powersyncCredentialsInvalid, ThunderboltConnector } from './connector'

/** An AK with no primary pointer: `storeAK` keeps no pointer when the sealed one is not mintable. */
const storeAKWithoutPointer = async () => storeAK(await generateAK(), { keyVersion: null, primaryKeyId: legacyKeyId })

const authToken = 'test-auth-token'
const backendUrl = 'https://api.test/v1'
const env: { VITE_AUTH_MODE?: string } = import.meta.env

/** A PowerSync JWT naming `sub`; the connector reads the claim without verifying it. */
const syncTokenFor = (sub: string) => `header.${btoa(JSON.stringify({ sub })).replace(/=+$/, '')}.signature`
const ownerSyncToken = syncTokenFor('user-a')

// The connector syncs only as the open slot's owner, so every test runs with user-a's slot open.
beforeEach(async () => {
  await openTestLocalData('user-a')
  setCachedSession({ user: { id: 'user-a' } })
})

afterEach(() => {
  closeTestLocalData()
  clearCachedSession()
})

const createFetchStub = (fetchMock: ReturnType<typeof mock>): typeof fetch =>
  Object.assign((input: RequestInfo | URL, init?: RequestInit) => fetchMock(input, init), {
    preconnect: globalThis.fetch.preconnect,
  })

/** Queue a write that needs no encrypted payload, with observable acknowledgement. */
const createQueuedUpload = () => {
  const complete = mock(async () => {})
  const database = {
    currentStatus: { hasSynced: true },
    getNextCrudTransaction: async () => ({
      crud: [{ op: 'DELETE', table: 'tasks', id: 'row-1', opData: null }],
      complete,
    }),
  } as unknown as CommonPowerSyncDatabase
  return { database, complete }
}

describe('handleCredentialsInvalidIfNeeded', () => {
  let dispatchSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    dispatchSpy = spyOn(window, 'dispatchEvent').mockImplementation(() => true)
  })

  afterEach(() => {
    dispatchSpy.mockRestore()
  })

  it('dispatches event with reason account_deleted for 410', () => {
    const result = handleCredentialsInvalidIfNeeded(410, {})

    expect(result).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'account_deleted' } }),
    )
  })

  it('dispatches event with reason device_revoked for 403 + DEVICE_DISCONNECTED', () => {
    const result = handleCredentialsInvalidIfNeeded(403, { code: 'DEVICE_DISCONNECTED' })

    expect(result).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'device_revoked' } }),
    )
  })

  it('dispatches event with reason device_id_taken for 409 + DEVICE_ID_TAKEN', () => {
    const result = handleCredentialsInvalidIfNeeded(409, { code: 'DEVICE_ID_TAKEN' })

    expect(result).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'device_id_taken' } }),
    )
  })

  it('dispatches event with reason device_id_required for 400 + DEVICE_ID_REQUIRED', () => {
    const result = handleCredentialsInvalidIfNeeded(400, { code: 'DEVICE_ID_REQUIRED' })

    expect(result).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'device_id_required' } }),
    )
  })

  it('dispatches event with reason session_expired for 401', () => {
    const result = handleCredentialsInvalidIfNeeded(401, {})

    expect(result).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'session_expired' } }),
    )
  })

  it('dispatches event with reason sync_not_permitted for 403 + ANONYMOUS_SYNC_FORBIDDEN', () => {
    const result = handleCredentialsInvalidIfNeeded(403, { code: 'ANONYMOUS_SYNC_FORBIDDEN' })

    expect(result).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'sync_not_permitted' } }),
    )
  })

  it('does not dispatch and returns false for 403 with an unknown code', () => {
    const result = handleCredentialsInvalidIfNeeded(403, { code: 'somethingElse' })

    expect(result).toBe(false)
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('does not dispatch and returns false for 403 without DEVICE_DISCONNECTED', () => {
    const result = handleCredentialsInvalidIfNeeded(403, { code: 'OTHER_ERROR' })

    expect(result).toBe(false)
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('does not dispatch and returns false for 403 with empty body', () => {
    const result = handleCredentialsInvalidIfNeeded(403, {})

    expect(result).toBe(false)
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('does not dispatch and returns false for 400 without DEVICE_ID_REQUIRED', () => {
    const result = handleCredentialsInvalidIfNeeded(400, { code: 'INVALID_REQUEST' })

    expect(result).toBe(false)
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('does not dispatch and returns false for 404', () => {
    const result = handleCredentialsInvalidIfNeeded(404, {})

    expect(result).toBe(false)
    expect(dispatchSpy).not.toHaveBeenCalled()
  })
})

describe('ThunderboltConnector', () => {
  let savedAuthMode: string | undefined
  let fetchMock: ReturnType<typeof mock>
  let dispatchSpy: ReturnType<typeof spyOn>

  beforeEach(async () => {
    savedAuthMode = import.meta.env.VITE_AUTH_MODE
    // Default to consumer mode so tests don't depend on local .env
    delete env.VITE_AUTH_MODE
    fetchMock = mock()
    dispatchSpy = spyOn(window, 'dispatchEvent').mockImplementation(() => true)
    clearAuthToken()
    clearDeviceId()
    // These tests exercise the token endpoint's HTTP handling; stage an AK so
    // the download encryption gate short-circuits instead of probing the canary
    // (the gate itself is covered by the dedicated suites below).
    await clearAllKeys()
    await storeAKWithoutPointer()
  })

  afterEach(async () => {
    if (savedAuthMode === undefined) {
      delete env.VITE_AUTH_MODE
    } else {
      env.VITE_AUTH_MODE = savedAuthMode
    }
    dispatchSpy.mockRestore()
    // Clear the auth token/device id so the last test's value can't leak into
    // the next test file and trigger AuthProvider's mount get-session call.
    clearAuthToken()
    clearDeviceId()
    await clearAllKeys()
  })

  it.each([200, 401])('rejects a token response for a replaced account (%i)', async (status) => {
    setAuthToken(authToken)
    fetchMock.mockImplementation(async () => {
      setAuthToken('replacement')
      return Response.json(
        {
          token: 'old-sync-token',
          powerSyncUrl: 'https://sync.test',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        { status },
      )
    })
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
    expect(await connector.fetchCredentials()).toBeNull()
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('never sends an old account’s queued upload using the replacement account’s token', async () => {
    setAuthToken(authToken)
    await storePrimaryKeyId('1')
    const { database, complete } = createQueuedUpload()
    const readTransaction = database.getNextCrudTransaction.bind(database)
    const queued = spyOn(database, 'getNextCrudTransaction').mockImplementation(async () => {
      setAuthToken('replacement')
      return readTransaction()
    })
    try {
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
      await expect(connector.uploadData(database)).rejects.toThrow('Session changed while preparing sync upload')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(complete).not.toHaveBeenCalled()
    } finally {
      queued.mockRestore()
    }
  })

  it.each([200, 401])('does not acknowledge or invalidate a replaced account after upload (%i)', async (status) => {
    setAuthToken(authToken)
    await storePrimaryKeyId('1')
    const { database, complete } = createQueuedUpload()
    fetchMock.mockImplementation(async () => {
      setAuthToken('replacement')
      return Response.json({}, { status })
    })
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
    await expect(connector.uploadData(database)).rejects.toThrow()
    expect(complete).not.toHaveBeenCalled()
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('discards cookie-only credentials when cleanup ends their lifetime before auth storage changes', async () => {
    env.VITE_AUTH_MODE = 'sso'
    const entered = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    fetchMock.mockImplementation(() => {
      entered.resolve()
      return response.promise
    })
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
    const pending = connector.fetchCredentials()
    await entered.promise
    invalidateAuthRequests()
    response.resolve(
      Response.json({
        token: 'old-cookie-account',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        powerSyncUrl: 'https://sync.test',
      }),
    )
    expect(await pending).toBeNull()
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('withholds encrypted credentials and queued uploads on runtimes without Web Locks', async () => {
    setAuthToken(authToken)
    await storePrimaryKeyId('0')
    const previous = navigator.locks
    const { database, complete } = createQueuedUpload()
    try {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: {} })
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
      expect(await connector.fetchCredentials()).toBeNull()
      await expect(connector.uploadData(database)).rejects.toThrow(
        'Encrypted sync requires Web Locks in a secure context',
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(complete).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: previous })
    }
  })

  it('still permits an explicitly plaintext account without Web Locks', async () => {
    setAuthToken(authToken)
    await clearAllKeys()
    const previous = navigator.locks
    const { database, complete } = createQueuedUpload()
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/encryption/canary')) {
        return new Response(null, { status: 404 })
      }
      if (url.endsWith('/powersync/token')) {
        return Response.json({
          token: ownerSyncToken,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          powerSyncUrl: 'https://sync.test',
        })
      }
      return new Response(null, { status: 204 })
    })
    try {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: {} })
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
      expect((await connector.fetchCredentials())?.token).toBe(ownerSyncToken)
      await connector.uploadData(database)
      expect(complete).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: previous })
    }
  })

  it('fetchCredentials returns null when no auth token', async () => {
    clearAuthToken()
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const result = await connector.fetchCredentials()

    expect(result).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetchCredentials returns credentials when backend returns 200', async () => {
    setAuthToken(authToken)
    const tokenData = {
      token: ownerSyncToken,
      expiresAt: '2025-12-31T00:00:00Z',
      powerSyncUrl: 'wss://ps.test/sync',
    }
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(tokenData), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const result = await connector.fetchCredentials()

    expect(result).toEqual({
      endpoint: tokenData.powerSyncUrl,
      token: tokenData.token,
      expiresAt: new Date(tokenData.expiresAt),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/powersync/token')
    const headers = init.headers as Record<string, string>
    expect(headers['Authorization']).toBe(`Bearer ${authToken}`)
    expect(headers['X-Device-ID']).toBeTruthy()
    expect(headers['X-Device-Name']).toBeTruthy()
  })

  for (const connectorUrl of [backendUrl, `${backendUrl}/`]) {
    it(`fetchCredentials uses the exact token endpoint for ${connectorUrl}`, async () => {
      setAuthToken(authToken)
      fetchMock.mockResolvedValue(
        Response.json({
          token: ownerSyncToken,
          expiresAt: '2025-12-31T00:00:00Z',
          powerSyncUrl: 'wss://ps.test/sync',
        }),
      )
      const connector = new ThunderboltConnector(connectorUrl, createFetchStub(fetchMock))

      await connector.fetchCredentials()

      const url = fetchMock.mock.calls[0]?.[0]
      expect(url).toBe('https://api.test/v1/powersync/token')
      expect(url).not.toContain('/v1//')
    })

    it(`uploadData uses the exact upload endpoint for ${connectorUrl}`, async () => {
      setAuthToken(authToken)
      // A verified primary key_id lets the v2 upload gate proceed; without it
      // uploadData defers (throws) before reaching the endpoint under test.
      await storePrimaryKeyId('0')
      const complete = mock(() => Promise.resolve())
      // `currentStatus` is non-optional on the real database, so the stub has to
      // carry it — `uploadData` reads it to classify create-only writes.
      const database = {
        getNextCrudTransaction: async () => ({ crud: [], haveMore: false, complete }),
        currentStatus: {},
      } as unknown as CommonPowerSyncDatabase
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
      const connector = new ThunderboltConnector(connectorUrl, createFetchStub(fetchMock))

      await connector.uploadData(database)

      const url = fetchMock.mock.calls[0]?.[0]
      expect(url).toBe('https://api.test/v1/powersync/upload')
      expect(url).not.toContain('/v1//')
      expect(complete).toHaveBeenCalledTimes(1)
    })
  }

  for (const hasPrimaryKey of [false, true]) {
    it(`uploadData preserves queued writes while signed out (primary key present: ${hasPrimaryKey})`, async () => {
      if (hasPrimaryKey) {
        await storePrimaryKeyId('0')
      }
      const { database, complete } = createQueuedUpload()
      fetchMock.mockResolvedValue(Response.json({ error: 'Unauthorized' }, { status: 401 }))
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))

      await expect(connector.uploadData(database)).rejects.toThrow('Not signed in — deferring sync')

      expect(fetchMock).not.toHaveBeenCalled()
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(complete).not.toHaveBeenCalled()

      setAuthToken(authToken)
      await storePrimaryKeyId('0')
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
      await connector.uploadData(database)
      expect(complete).toHaveBeenCalledTimes(1)
    })
  }

  it('uploadData defers if the token disappears while the encryption probe is pending', async () => {
    setAuthToken(authToken)
    const { database, complete } = createQueuedUpload()
    fetchMock.mockImplementation(async () => {
      clearAuthToken()
      return Response.json({ error: 'Encryption not set up' }, { status: 404 })
    })
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))

    await expect(connector.uploadData(database)).rejects.toThrow(
      'Cannot confirm account encryption state — deferring upload instead of risking plaintext',
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${backendUrl}/encryption/canary`)
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  })

  it('fetchCredentials defers if the token disappears while the encryption probe is pending', async () => {
    setAuthToken(authToken)
    await clearAllKeys()
    fetchMock.mockImplementation(async () => {
      clearAuthToken()
      return Response.json({ error: 'Encryption not set up' }, { status: 404 })
    })
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))

    expect(await connector.fetchCredentials()).toBeNull()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${backendUrl}/encryption/canary`)
    expect(dispatchSpy).not.toHaveBeenCalled()
  })

  it('reports auth loss during key lookup without misclassifying it as missing encryption keys', async () => {
    setAuthToken(authToken)
    await clearAllKeys()
    const syncEventSpy = spyOn(syncTracker, 'trackSyncEvent').mockImplementation(() => {})
    try {
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))
      const credentials = connector.fetchCredentials()
      clearAuthToken()

      expect(await credentials).toBeNull()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(syncEventSpy).toHaveBeenCalledWith('sync_credentials_error', {
        had_token: true,
        error: 'Error: Not signed in — deferring sync',
      })
      expect(syncEventSpy).not.toHaveBeenCalledWith(
        'sync_credentials_error',
        expect.objectContaining({ error_code: 'KEYRING_MISSING' }),
      )
    } finally {
      syncEventSpy.mockRestore()
    }
  })

  it('uploadData uses SSO cookies when no bearer token is stored', async () => {
    ;(import.meta.env as Record<string, unknown>).VITE_AUTH_MODE = 'sso'
    await storePrimaryKeyId('0')
    const { database, complete } = createQueuedUpload()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))

    await connector.uploadData(database)

    expect(fetchMock).toHaveBeenCalledWith(
      `${backendUrl}/powersync/upload`,
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('uploadData still reports an expired bearer session without completing queued writes', async () => {
    setAuthToken(authToken)
    await storePrimaryKeyId('0')
    const { database, complete } = createQueuedUpload()
    fetchMock.mockResolvedValue(Response.json({ error: 'Unauthorized' }, { status: 401 }))
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchMock))

    await expect(connector.uploadData(database)).rejects.toThrow('Upload failed: 401')

    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'session_expired' } }),
    )
    expect(complete).not.toHaveBeenCalled()
  })

  it('fetchCredentials returns null and dispatches event when backend returns 410', async () => {
    setAuthToken(authToken)
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({}), {
          status: 410,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const result = await connector.fetchCredentials()

    expect(result).toBeNull()
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'account_deleted' } }),
    )
  })

  it('fetchCredentials returns null and dispatches session_expired when backend returns 401', async () => {
    setAuthToken(authToken)
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({}), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const result = await connector.fetchCredentials()

    expect(result).toBeNull()
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'session_expired' } }),
    )
  })

  it('fetchCredentials returns null on network error', async () => {
    setAuthToken(authToken)
    fetchMock.mockImplementation(() => Promise.reject(new Error('Network error')))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const resultPromise = connector.fetchCredentials()
    await act(async () => {
      await getClock().runAllAsync()
    })
    const result = await resultPromise

    expect(result).toBeNull()
  })

  it('fetchCredentials returns null and dispatches sync_not_permitted for 403 + ANONYMOUS_SYNC_FORBIDDEN', async () => {
    setAuthToken(authToken)
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'Forbidden', code: 'ANONYMOUS_SYNC_FORBIDDEN' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const result = await connector.fetchCredentials()

    expect(result).toBeNull()
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'sync_not_permitted' } }),
    )
  })

  it('fetchCredentials does not log to console.error for the quiet ANONYMOUS_SYNC_FORBIDDEN 403', async () => {
    setAuthToken(authToken)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: 'Forbidden', code: 'ANONYMOUS_SYNC_FORBIDDEN' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      )
      const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

      const result = await connector.fetchCredentials()

      expect(result).toBeNull()
      // Assert only the credentials-fetch log is suppressed, not "no console.error
      // anywhere". The connector also calls trackSyncEvent → trackEvent, whose catch
      // block logs if posthogClient.capture() throws. posthogClient is a module-level
      // singleton in lib/posthog.tsx that other test files (notably posthog.test.ts,
      // which does mock.module('posthog-js') + initPosthog) leave initialized — under
      // --randomize, that leaked client can throw during this test. Fixing the
      // singleton properly is a follow-up; the scoped assertion is what the test name
      // promises.
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to fetch PowerSync credentials'),
        expect.anything(),
        expect.anything(),
      )
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe('ThunderboltConnector primary-key load (TD3)', () => {
  let savedAuthMode: string | undefined
  let fetchMock: ReturnType<typeof mock>

  // A DELETE op keeps `encodeForUpload` a no-op, so uploadData exercises only the
  // primary-key-load path we're testing (encryption of a real column is Track C's concern).
  const makeDatabase = (): CommonPowerSyncDatabase =>
    ({
      // The real database always carries `currentStatus`; `uploadData` reads it
      // before reaching the primary-key path under test. DELETE is never
      // create-only, so the value itself is immaterial here.
      currentStatus: { hasSynced: true },
      getNextCrudTransaction: async () => ({
        crud: [{ op: 'DELETE', table: 'tasks', id: 'row-1', opData: null }],
        complete: async () => {},
      }),
    }) as unknown as CommonPowerSyncDatabase

  const okResponse = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

  const requestedUrls = (): string[] => fetchMock.mock.calls.map((call) => call[0] as string)

  beforeEach(async () => {
    savedAuthMode = import.meta.env.VITE_AUTH_MODE
    delete env.VITE_AUTH_MODE
    setAuthToken(authToken)
    fetchMock = mock(() => Promise.resolve(okResponse({})))
    await clearAllKeys()
  })

  afterEach(async () => {
    if (savedAuthMode === undefined) {
      delete env.VITE_AUTH_MODE
    } else {
      env.VITE_AUTH_MODE = savedAuthMode
    }
    await clearAllKeys()
    clearAuthToken()
    clearDeviceId()
  })

  it('never adopts the metadata pointer — defers and nudges an envelope adoption (THU-890)', async () => {
    // This used to store `metadata.primary_key_id`, which made the connector
    // the door for a grammar-valid pointer rollback ('0' served after a
    // rotation moved the primary to '1'). The pointer's only trusted source is
    // now the AK envelope: the connector defers the batch and posts a
    // key-request so the main-thread responder re-adopts.
    await storeAKWithoutPointer()
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url.includes('/encryption/canary') ? okResponse({ primary_key_id: '0' }) : okResponse({})),
    )
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    // Spy on the channel's post rather than listening: delivery is async and
    // this suite runs under a controlled clock, so a listener would race.
    const nudges: unknown[] = []
    const postSpy = spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(function (
      this: BroadcastChannel,
      message: unknown,
    ) {
      nudges.push(message)
    })
    try {
      await expect(connector.uploadData(makeDatabase())).rejects.toThrow(/deferring upload until the envelope/)
    } finally {
      postSpy.mockRestore()
    }

    expect(await getPrimaryKeyId()).toBeNull()
    expect(requestedUrls().some((url) => url.includes('/powersync/upload'))).toBe(false)
    expect(nudges).toContainEqual({ type: 'key-request', keyId: '0', reason: 'unknown-key' })
  })

  it('does not fetch metadata when a primary key_id is already loaded', async () => {
    await storeAKWithoutPointer()
    await storePrimaryKeyId('3')
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    await connector.uploadData(makeDatabase())

    expect(requestedUrls().some((url) => url.includes('/encryption/canary'))).toBe(false)
    expect(await getPrimaryKeyId()).toBe('3')
  })
})

describe('ThunderboltConnector upload encryption gate', () => {
  let savedAuthMode: string | undefined
  let fetchMock: ReturnType<typeof mock>

  /** A PATCH on an encrypted column (`tasks.item`) — the payload that must never
   *  reach the server as plaintext once the account is encrypted. */
  const makeDatabase = () => {
    let completed = false
    const database = {
      // An established device: `hasSynced` only drives the create-only tag,
      // which never applies to the PATCH below, but the real database always
      // carries `currentStatus` and `uploadData` reads it before the gate.
      currentStatus: { hasSynced: true },
      getNextCrudTransaction: async () => ({
        crud: [{ op: 'PATCH', table: 'tasks', id: 'row-1', opData: { item: 'buy milk' } }],
        complete: async () => {
          completed = true
        },
      }),
    } as unknown as CommonPowerSyncDatabase
    return { database, wasCompleted: () => completed }
  }

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  /** Route `/encryption/canary` to `canary`; everything else succeeds. */
  const routeCanary = (canary: () => Response | Promise<Response>) =>
    mock((url: string) =>
      url.includes('/encryption/canary') ? Promise.resolve(canary()) : Promise.resolve(jsonResponse({})),
    )

  const requestedUrls = (): string[] => fetchMock.mock.calls.map((call) => call[0] as string)
  const uploadAttempted = (): boolean => requestedUrls().some((url) => url.includes('/powersync/upload'))

  beforeEach(async () => {
    savedAuthMode = import.meta.env.VITE_AUTH_MODE
    delete env.VITE_AUTH_MODE
    setAuthToken(authToken)
    await clearAllKeys()
    resetCodecState()
  })

  afterEach(async () => {
    if (savedAuthMode === undefined) {
      delete env.VITE_AUTH_MODE
    } else {
      env.VITE_AUTH_MODE = savedAuthMode
    }
    await clearAllKeys()
    resetCodecState()
    clearAuthToken()
    clearDeviceId()
  })

  it('refuses to upload when the account is encrypted but this device has no access key', async () => {
    // The regression: a stale client's queued writes flushing after an upgrade,
    // before the keyring reaches this device. Must defer, never upload plaintext.
    fetchMock = routeCanary(() => jsonResponse({ primary_key_id: '0' }))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)
    const { database, wasCompleted } = makeDatabase()

    await expect(connector.uploadData(database)).rejects.toThrow(/no access key/)

    expect(uploadAttempted()).toBe(false)
    // Not completing the transaction is what preserves the writes for a retry.
    expect(wasCompleted()).toBe(false)
  })

  it('defers the upload whatever pointer the server serves — "v1" steer included (THU-876/THU-890)', async () => {
    // This used to be the second place a served pointer became durable local
    // state. Post-THU-890 the connector never reads the metadata pointer at
    // all: honest, steered ('v1') or rolled back ('0'), the answer is the same
    // defer until an adopted envelope supplies the pointer.
    await storeAKWithoutPointer()
    fetchMock = routeCanary(() => jsonResponse({ primary_key_id: 'v1' }))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)
    const { database, wasCompleted } = makeDatabase()

    await expect(connector.uploadData(database)).rejects.toThrow(/deferring upload until the envelope/)

    expect(uploadAttempted()).toBe(false)
    expect(wasCompleted()).toBe(false)
    // Nothing durable was written, so a later honest adoption still lands.
    expect(await getPrimaryKeyId()).toBeNull()
  })

  it('uploads plaintext for an account that never enabled E2EE (404)', async () => {
    fetchMock = routeCanary(() => jsonResponse({ error: 'Encryption not set up' }, 404))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)
    const { database, wasCompleted } = makeDatabase()

    await connector.uploadData(database)

    expect(uploadAttempted()).toBe(true)
    expect(wasCompleted()).toBe(true)
    const uploadCall = fetchMock.mock.calls.find((call) => (call[0] as string).includes('/powersync/upload'))
    expect((uploadCall?.[1] as RequestInit).body).toContain('buy milk')
  })

  it('defers the upload when the encryption probe fails', async () => {
    fetchMock = routeCanary(() => jsonResponse({ error: 'boom' }, 500))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)
    const { database, wasCompleted } = makeDatabase()

    await expect(connector.uploadData(database)).rejects.toThrow(/Cannot confirm account encryption state/)

    expect(uploadAttempted()).toBe(false)
    expect(wasCompleted()).toBe(false)
  })

  it('defers the upload AND surfaces session_expired when the probe is rejected with 401', async () => {
    // The upload gate shares the probe, and it too runs before any authed
    // request that would otherwise report the dead session.
    const dispatchSpy = spyOn(window, 'dispatchEvent').mockImplementation(() => true)
    try {
      fetchMock = routeCanary(() => jsonResponse({ error: 'Unauthorized' }, 401))
      const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)
      const { database, wasCompleted } = makeDatabase()

      await expect(connector.uploadData(database)).rejects.toThrow(/Cannot confirm account encryption state/)

      expect(uploadAttempted()).toBe(false)
      expect(wasCompleted()).toBe(false)
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: powersyncCredentialsInvalid, detail: { reason: 'session_expired' } }),
      )
    } finally {
      dispatchSpy.mockRestore()
    }
  })

  it('defers the upload when the encryption probe cannot reach the backend', async () => {
    // Offline must not be read as "account not encrypted".
    fetchMock = routeCanary(() => {
      throw new Error('network down')
    })
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)
    const { database, wasCompleted } = makeDatabase()

    await expect(connector.uploadData(database)).rejects.toThrow(/Cannot confirm account encryption state/)

    expect(uploadAttempted()).toBe(false)
    expect(wasCompleted()).toBe(false)
  })
})

describe('ThunderboltConnector download encryption gate', () => {
  let savedAuthMode: string | undefined
  let fetchMock: ReturnType<typeof mock>
  let dispatchSpy: ReturnType<typeof spyOn>

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const tokenResponse = () =>
    jsonResponse({ token: ownerSyncToken, expiresAt: '2099-12-31T00:00:00Z', powerSyncUrl: 'wss://ps.test/sync' })

  /** Route `/encryption/canary` to `canary`; the token endpoint always succeeds. */
  const routeCanary = (canary: () => Response | Promise<Response>) =>
    mock((url: string) =>
      url.includes('/encryption/canary') ? Promise.resolve(canary()) : Promise.resolve(tokenResponse()),
    )

  const requestedUrls = (): string[] => fetchMock.mock.calls.map((call) => call[0] as string)
  const tokenRequested = (): boolean => requestedUrls().some((url) => url.includes('/powersync/token'))
  const canaryRequested = (): boolean => requestedUrls().some((url) => url.includes('/encryption/canary'))
  const invalidReasons = (): string[] =>
    (dispatchSpy.mock.calls as [Event][])
      .map(([event]) => event)
      .filter((event): event is CustomEvent<{ reason: string }> => event.type === powersyncCredentialsInvalid)
      .map((event) => event.detail.reason)

  beforeEach(async () => {
    savedAuthMode = import.meta.env.VITE_AUTH_MODE
    delete env.VITE_AUTH_MODE
    setAuthToken(authToken)
    dispatchSpy = spyOn(window, 'dispatchEvent').mockImplementation(() => true)
    await clearAllKeys()
    resetCodecState()
  })

  afterEach(async () => {
    if (savedAuthMode === undefined) {
      delete env.VITE_AUTH_MODE
    } else {
      env.VITE_AUTH_MODE = savedAuthMode
    }
    dispatchSpy.mockRestore()
    await clearAllKeys()
    resetCodecState()
    clearAuthToken()
    clearDeviceId()
  })

  it('withholds credentials when the account is encrypted but this device has no keyring', async () => {
    // A v1-trusted device on an already-migrated account: syncing would persist
    // raw ciphertext into local SQLite via the codec's passthrough.
    fetchMock = routeCanary(() => jsonResponse({ primary_key_id: '0' }))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    expect(await connector.fetchCredentials()).toBeNull()
    expect(tokenRequested()).toBe(false)
    // A set-up account is a healthy answer, not a credentials problem.
    expect(invalidReasons()).toEqual([])
  })

  it('issues credentials once an AK is present, without probing', async () => {
    await storeAKWithoutPointer()
    fetchMock = routeCanary(() => jsonResponse({ primary_key_id: '0' }))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const credentials = await connector.fetchCredentials()

    expect(credentials?.token).toBe(ownerSyncToken)
    expect(requestedUrls().some((url) => url.includes('/encryption/canary'))).toBe(false)
  })

  it('issues credentials for an account that never enabled E2EE', async () => {
    fetchMock = routeCanary(() => jsonResponse({ error: 'Encryption not set up' }, 404))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const credentials = await connector.fetchCredentials()

    expect(credentials?.token).toBe(ownerSyncToken)
    expect(canaryRequested()).toBe(true)
    expect(invalidReasons()).toEqual([])
  })

  it('withholds credentials when the encryption probe fails', async () => {
    // An unprovable state must not be read as "nothing to decrypt".
    fetchMock = routeCanary(() => jsonResponse({ error: 'boom' }, 500))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    expect(await connector.fetchCredentials()).toBeNull()
    expect(tokenRequested()).toBe(false)
    // A 5xx says nothing about the session — inventing a reason here would pop
    // the sign-in modal on every backend hiccup.
    expect(invalidReasons()).toEqual([])
  })

  it('withholds credentials without invalidating when the probe cannot reach the backend', async () => {
    fetchMock = routeCanary(() => {
      throw new Error('network down')
    })
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    expect(await connector.fetchCredentials()).toBeNull()
    expect(tokenRequested()).toBe(false)
    expect(invalidReasons()).toEqual([])
  })

  it('surfaces session_expired when the probe is rejected with 401', async () => {
    // The gate short-circuits before `/powersync/token`, so the canary is the
    // ONLY request a keyless device makes. Without routing its rejection to
    // `handleCredentialsInvalidIfNeeded` the auth failure is invisible: no
    // sign-in modal, and the device retries a dead session forever.
    fetchMock = routeCanary(() => jsonResponse({ error: 'Unauthorized' }, 401))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    expect(await connector.fetchCredentials()).toBeNull()
    expect(tokenRequested()).toBe(false)
    expect(invalidReasons()).toEqual(['session_expired'])
  })

  it('surfaces device_revoked when the probe is rejected with 403 + DEVICE_DISCONNECTED', async () => {
    fetchMock = routeCanary(() => jsonResponse({ code: 'DEVICE_DISCONNECTED' }, 403))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    expect(await connector.fetchCredentials()).toBeNull()
    expect(tokenRequested()).toBe(false)
    expect(invalidReasons()).toEqual(['device_revoked'])
  })

  it('withholds without invalidating for an uncoded 403', async () => {
    // A bare 403 proves nothing about the session (a gateway, a WAF, a route
    // guard we do not model), so it stays an unprovable `unknown` — withheld,
    // but no modal. Only the coded 403s are an authorization verdict.
    fetchMock = routeCanary(() => jsonResponse({ error: 'Forbidden' }, 403))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    expect(await connector.fetchCredentials()).toBeNull()
    expect(tokenRequested()).toBe(false)
    expect(invalidReasons()).toEqual([])
  })

  it('does not probe at all when an AK is present, so a canary 401 cannot fire', async () => {
    await storeAKWithoutPointer()
    fetchMock = routeCanary(() => jsonResponse({ error: 'Unauthorized' }, 401))
    const connector = new ThunderboltConnector(backendUrl, fetchMock as unknown as typeof fetch)

    const credentials = await connector.fetchCredentials()

    expect(credentials?.token).toBe(ownerSyncToken)
    expect(canaryRequested()).toBe(false)
    expect(invalidReasons()).toEqual([])
  })
})

describe('isCreateOnlyWrite', () => {
  it('marks a PUT queued before the first sync as create-only', () => {
    // GH #1299: this is the seeded `user_has_completed_onboarding = false` a
    // fresh device queues at boot. It must not beat the account's real value.
    expect(isCreateOnlyWrite('PUT', false)).toBe(true)
  })

  it('leaves a PUT unconditional once the device has synced', () => {
    expect(isCreateOnlyWrite('PUT', true)).toBe(false)
  })

  it('never constrains PATCH, so resetting a setting to its default still propagates', () => {
    // A reset writes content identical to a fresh seed, hash included, so any
    // content-based rule would swallow it. It reaches the server as a PATCH
    // (the row already exists locally), which this rule deliberately ignores.
    expect(isCreateOnlyWrite('PATCH', false)).toBe(false)
    expect(isCreateOnlyWrite('PATCH', true)).toBe(false)
  })

  it('never constrains DELETE', () => {
    expect(isCreateOnlyWrite('DELETE', false)).toBe(false)
    expect(isCreateOnlyWrite('DELETE', true)).toBe(false)
  })
})

describe('ThunderboltConnector.uploadData', () => {
  let savedAuthMode: string | undefined

  const uploadOperationSchema = z.strictObject({
    op: z.enum(['PUT', 'PATCH', 'DELETE']),
    type: z.string(),
    id: z.string(),
    data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    ifAbsent: z.boolean().optional(),
    ifProviderConnectionUnset: z.strictObject({ provider: z.string() }).optional(),
  })
  const uploadPayloadSchema = z.strictObject({ operations: z.array(uploadOperationSchema) })

  const crudEntry = (
    op: string,
    id: string,
    table = 'settings',
    metadata?: string,
    opData: z.infer<typeof uploadOperationSchema>['data'] = { value: 'false' },
  ) => ({
    op,
    table,
    id,
    opData,
    metadata,
  })

  const stubDatabase = (
    hasSynced: boolean,
    crud: ReturnType<typeof crudEntry>[],
    complete: () => Promise<void> = async () => {},
  ) =>
    ({
      currentStatus: { hasSynced },
      getNextCrudTransaction: async () => ({ crud: structuredClone(crud), complete }),
    }) as unknown as CommonPowerSyncDatabase

  /**
   * These tests are about the create-only tag, not encryption, so the account
   * answers the gate's probe with "E2EE was never set up" — the one state in
   * which `uploadData` is allowed to pass plaintext through. Anything else and
   * the gate defers the batch before a payload is ever built.
   */
  const uploadFetchSpy = () =>
    mock(async (url: string) =>
      url.includes('/encryption/canary')
        ? new Response(JSON.stringify({ error: 'Encryption not set up' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          })
        : Response.json({ success: true }),
    )

  /** Picks the upload call by URL — the probe above is also on the spy. */
  const uploadedOperations = (fetchSpy: ReturnType<typeof mock>) => {
    const call = fetchSpy.mock.calls.find(([url]) => (url as string).includes('/powersync/upload'))
    if (!call) {
      throw new Error('no upload request was made')
    }
    const [, init] = call as [string, RequestInit]
    return uploadPayloadSchema.parse(JSON.parse(init.body as string)).operations
  }

  beforeEach(async () => {
    savedAuthMode = import.meta.env.VITE_AUTH_MODE
    delete env.VITE_AUTH_MODE
    setAuthToken(authToken)
    await clearAllKeys()
    resetCodecState()
  })

  afterEach(async () => {
    if (savedAuthMode === undefined) {
      delete env.VITE_AUTH_MODE
    } else {
      env.VITE_AUTH_MODE = savedAuthMode
    }
    await clearAllKeys()
    resetCodecState()
    clearAuthToken()
    clearDeviceId()
  })

  it('tags PUTs queued before the first sync as create-only (GH #1299)', async () => {
    const fetchSpy = uploadFetchSpy()
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))

    await connector.uploadData(stubDatabase(false, [crudEntry('PUT', 'user_has_completed_onboarding')]))

    expect(uploadedOperations(fetchSpy)[0].ifAbsent).toBe(true)
  })

  it('leaves the payload unchanged once the device has synced', async () => {
    const fetchSpy = uploadFetchSpy()
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))

    await connector.uploadData(stubDatabase(true, [crudEntry('PUT', 'user_has_completed_onboarding')]))

    // Absent rather than `false`: an established device must send exactly what
    // previous builds sent, so the new field only appears in the window it is
    // needed for.
    expect(uploadedOperations(fetchSpy)[0]).not.toHaveProperty('ifAbsent')
  })

  it.each([
    { op: 'PUT', table: 'provider_connections', metadata: providerConnectionMigrationMetadata, createOnly: true },
    { op: 'PUT', table: 'provider_connections', metadata: undefined, createOnly: false },
    { op: 'PUT', table: 'provider_connections', metadata: 'other-write', createOnly: false },
    { op: 'PATCH', table: 'provider_connections', metadata: providerConnectionMigrationMetadata, createOnly: false },
    { op: 'DELETE', table: 'provider_connections', metadata: providerConnectionMigrationMetadata, createOnly: false },
    { op: 'PUT', table: 'models', metadata: providerConnectionMigrationMetadata, createOnly: false },
  ])(
    'applies migration create-only intent after prior sync ($op/$table/$metadata)',
    async ({ op, table, metadata, createOnly }) => {
      const fetchSpy = uploadFetchSpy()
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))
      await connector.uploadData(stubDatabase(true, [crudEntry(op, 'legacy-model:one', table, metadata)]))
      const [uploaded] = uploadedOperations(fetchSpy)
      expect(uploaded.ifAbsent).toBe(createOnly ? true : undefined)
      expect(uploaded).not.toHaveProperty('metadata')
      expect(uploaded.data).not.toHaveProperty('_metadata')
    },
  )

  it.each([
    { op: 'PATCH', table: 'models', metadata: `${modelConnectionMigrationMetadataPrefix}otari`, provider: 'otari' },
    { op: 'PATCH', table: 'models', metadata: undefined, provider: undefined },
    { op: 'PATCH', table: 'models', metadata: providerConnectionMigrationMetadata, provider: undefined },
    { op: 'PATCH', table: 'models', metadata: modelConnectionMigrationMetadataPrefix, provider: undefined },
    { op: 'PUT', table: 'models', metadata: `${modelConnectionMigrationMetadataPrefix}otari`, provider: undefined },
    { op: 'DELETE', table: 'models', metadata: `${modelConnectionMigrationMetadataPrefix}otari`, provider: undefined },
    {
      op: 'PATCH',
      table: 'provider_connections',
      metadata: `${modelConnectionMigrationMetadataPrefix}otari`,
      provider: undefined,
    },
  ])(
    'conditions only migration model links on the original provider ($op/$table/$metadata)',
    async ({ op, table, metadata, provider }) => {
      const fetchSpy = uploadFetchSpy()
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))
      const data = { provider_connection_id: 'legacy-model:one' }
      await connector.uploadData(stubDatabase(true, [crudEntry(op, 'one', table, metadata, data)]))
      const [uploaded] = uploadedOperations(fetchSpy)
      expect(uploaded.ifProviderConnectionUnset).toEqual(provider ? { provider } : undefined)
      expect(uploaded).not.toHaveProperty('ifAbsent')
      expect(uploaded).not.toHaveProperty('metadata')
      expect(uploaded.data).toEqual(data)
    },
  )

  it('retains migration create-only intent when a failed upload retries after the device has synced', async () => {
    const attempts: z.infer<typeof uploadPayloadSchema>[] = []
    const complete = mock(async () => {})
    const source = [
      crudEntry('PUT', 'oauth:tinfoil', 'provider_connections', providerConnectionMigrationMetadata),
      crudEntry('PATCH', 'one', 'models', `${modelConnectionMigrationMetadataPrefix}tinfoil`, {
        provider_connection_id: 'oauth:tinfoil',
      }),
    ]
    const database = stubDatabase(true, source, complete)
    const fetchSpy = mock(async (url: string, init?: RequestInit) => {
      if (url.includes('/encryption/canary')) {
        return Response.json({ error: 'Encryption not set up' }, { status: 404 })
      }
      attempts.push(uploadPayloadSchema.parse(JSON.parse(init!.body as string)))
      return Response.json({ success: attempts.length > 1 }, { status: attempts.length === 1 ? 503 : 200 })
    })
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))
    await expect(connector.uploadData(database)).rejects.toThrow('Upload failed: 503')
    expect(complete).not.toHaveBeenCalled()
    await connector.uploadData(database)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toEqual(attempts[1])
    expect(attempts.every(({ operations }) => operations[0].ifAbsent === true)).toBe(true)
    expect(attempts.map(({ operations }) => operations[1].ifProviderConnectionUnset)).toEqual([
      { provider: 'tinfoil' },
      { provider: 'tinfoil' },
    ])
  })

  it('never tags a PATCH, so an edit made before the first sync still wins', async () => {
    const fetchSpy = uploadFetchSpy()
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))

    await connector.uploadData(stubDatabase(false, [crudEntry('PATCH', 'currency')]))

    expect(uploadedOperations(fetchSpy)[0]).not.toHaveProperty('ifAbsent')
  })
})

describe('ThunderboltConnector local data ownership (THU-963)', () => {
  const tokenResponse = (sub: string) =>
    Response.json({
      token: syncTokenFor(sub),
      powerSyncUrl: 'wss://ps.test/sync',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })

  /** Upload probe says "never enabled E2EE", so a permitted batch goes through as plaintext. */
  const uploadFetch = () =>
    mock(async (url: string) =>
      url.includes('/encryption/canary')
        ? Response.json({ error: 'Encryption not set up' }, { status: 404 })
        : Response.json({ success: true }),
    )

  beforeEach(async () => {
    localStorage.clear()
    spyOn(platform, 'isOpfsAvailable').mockResolvedValue(false)
    spyOn(platform, 'hasIndexedDbDatabase').mockResolvedValue(false)
    spyOn(adapterCache, 'disposeAllAdapters').mockResolvedValue()
    spyOn(encryption, 'handleFullWipe').mockResolvedValue()
    spyOn(window, 'dispatchEvent').mockImplementation(() => true)
    resetLocalDataOwnerForTests()
    await openLocalData()
    bindLocalData('user-a')
    setAuthToken(authToken)
    setCachedSession({ user: { id: 'user-a' } })
    await clearAllKeys()
    await storeAKWithoutPointer()
    resetCodecState()
  })

  afterEach(async () => {
    resetLocalDataOwnerForTests()
    mock.restore()
    clearAuthToken()
    clearDeviceId()
    await clearAllKeys()
    resetCodecState()
  })

  it('accepts the owner’s credentials and queue on a reload, before the session provider mounts', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    setCachedSession({ user: { id: 'user-a' }, session: { token: authToken, expiresAt } })
    const warn = spyOn(console, 'warn')
    resetLocalDataOwnerForTests()
    await openLocalData()

    const connector = new ThunderboltConnector(backendUrl, createFetchStub(mock(async () => tokenResponse('user-a'))))
    expect(await connector.fetchCredentials()).toMatchObject({ token: syncTokenFor('user-a') })
    expect(warn).not.toHaveBeenCalled()
    const { database, complete } = createQueuedUpload()
    await new ThunderboltConnector(backendUrl, createFetchStub(uploadFetch())).uploadData(database)
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('syncs the local database only with credentials for its owner', async () => {
    const forA = new ThunderboltConnector(backendUrl, createFetchStub(mock(async () => tokenResponse('user-a'))))
    expect(await forA.fetchCredentials()).toMatchObject({ token: syncTokenFor('user-a') })

    const forB = new ThunderboltConnector(backendUrl, createFetchStub(mock(async () => tokenResponse('user-b'))))
    expect(await forB.fetchCredentials()).toBeNull()
  })

  it('logs a sync token that names no account, and does not sync with it', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    spyOn(console, 'warn').mockImplementation(() => {})
    for (const token of ['no-dots', 'header.%%%.signature', `header.${btoa('[1]')}.signature`]) {
      const response = { token, powerSyncUrl: 'wss://ps.test/sync', expiresAt: new Date().toISOString() }
      const connector = new ThunderboltConnector(backendUrl, createFetchStub(mock(async () => Response.json(response))))
      expect(await connector.fetchCredentials()).toBeNull()
    }
    expect(error).toHaveBeenCalledTimes(3)
    expect(String(error.mock.calls[0][0])).toContain('names no account')
  })

  it('never uploads A’s queue under a session another tab signed in', async () => {
    // SSO-style: no token event reached this tab, so its local data status is still `ready`.
    setCachedSession({ user: { id: 'user-b' } })
    const fetchSpy = uploadFetch()
    const { database, complete } = createQueuedUpload()
    await expect(new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy)).uploadData(database)).rejects.toThrow(
      'belongs to another account',
    )
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  })

  it('never uploads A’s queue once B signs in, and still uploads it for A later', async () => {
    const reloads = spyOn(window.location, 'reload')
    /** Sign `userId` in on the open slot, and boot again once that reloads the page. */
    const switchTo = async (userId: string) => {
      const reloaded = Promise.withResolvers<void>()
      reloads.mockImplementation(() => reloaded.resolve())
      expect(bindLocalData(userId)).toBe(false)
      await reloaded.promise
      resetLocalDataOwnerForTests()
      return openLocalData()
    }
    const fetchSpy = uploadFetch()
    const connector = new ThunderboltConnector(backendUrl, createFetchStub(fetchSpy))
    const { database, complete } = createQueuedUpload()
    resetLocalDataOwnerForTests()
    const filenameOfA = await openLocalData()

    const reloaded = Promise.withResolvers<void>()
    reloads.mockImplementation(() => reloaded.resolve())
    expect(bindLocalData('user-b')).toBe(false)
    await expect(connector.uploadData(database)).rejects.toThrow('belongs to another account')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    await reloaded.promise

    // B boots into its own slot; A's queue waits untouched in A's slot until A signs in again.
    resetLocalDataOwnerForTests()
    expect(await openLocalData()).not.toBe(filenameOfA)
    expect(await switchTo('user-a')).toBe(filenameOfA)
    expect(bindLocalData('user-a')).toBe(true)
    await connector.uploadData(database)
    expect(complete).toHaveBeenCalledTimes(1)
  })
})
