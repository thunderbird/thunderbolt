/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { devicesTable } from '@/db/tables'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { createMockHttpClient } from '@/test-utils/http-client'
import { HttpClientProvider } from '@/contexts/http-client-context'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { v7 as uuidv7 } from 'uuid'
import type { ReactNode } from 'react'
import { MemoryRouter, useNavigate } from 'react-router'
import { eq } from 'drizzle-orm'
import { SQLiteRemoteSession } from 'drizzle-orm/sqlite-proxy'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { PowerSyncContext } from '@powersync/react'
import { DatabaseProvider } from '@/contexts/database-context'
import { createPowerSyncMockWithReactivity } from '@/test-utils/powersync-mock'
import 'fake-indexeddb/auto'
import { createClient, type HttpClient } from '@/lib/http'
import {
  generateKeyPair,
  generateMlKemKeyPair,
  storeKeyPair,
  clearAllKeys,
  markAKUnverified,
  exportPublicKey,
  exportMlKemPublicKey,
} from '@/crypto'
import { createDeviceApprovalFingerprint } from '@/crypto/device-approval-fingerprint'
import { setCachedSession, clearCachedSession } from '@/lib/session-cache'
import * as encryption from '@/services/encryption'
import { approvalCodeAttemptsKey } from '@/components/approve-device/approval-code-attempts'

const currentDeviceId = uuidv7()
const pendingDeviceId1 = uuidv7()

const deviceIdKey = 'thunderbolt_device_id'
const authTokenKey = 'thunderbolt_auth_token'
const sessionStorageKey = 'pending_device_dismissed_ids'

// Pure passthrough mock: shields this file from '@/db/encryption' overrides
// leaked by other test files (bun's mock.module leaks across files), and the
// afterAll restore keeps this file from leaking in turn. See testing.md §65.
const realEncryption = { ...(await import('@/db/encryption')) }
const realEncryptionConfig = { ...(await import('@/db/encryption/config')) }
mock.module('@/db/encryption', () => ({ ...realEncryption }))
afterAll(() => {
  mock.module('@/db/encryption', () => realEncryption)
  mock.module('@/db/encryption/config', () => realEncryptionConfig)
})

const { PendingDeviceModal } = await import('./pending-device-modal')

/** Test providers with a router that starts at `path`, because the modal reads the current route. */
const providersAt =
  (path: string, httpClient?: HttpClient) =>
  ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[path]}>
      <HttpClientProvider httpClient={httpClient ?? createMockHttpClient()}>{children}</HttpClientProvider>
    </MemoryRouter>
  )

const HttpClientWrapper = providersAt('/')

const LeaveButton = () => {
  const navigate = useNavigate()
  return <button onClick={() => navigate('/')}>Leave</button>
}

describe('PendingDeviceModal', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
    localStorage.setItem(deviceIdKey, currentDeviceId)
    localStorage.setItem(authTokenKey, 'test-token')
    useLocalSettingsStore.setState({ syncEnabled: true })
    sessionStorage.removeItem(sessionStorageKey)
  })

  afterEach(async () => {
    // Opening the approval dialog records a code attempt on this device.
    localStorage.removeItem(approvalCodeAttemptsKey)
    await clearAllKeys()
    clearCachedSession()
    localStorage.removeItem(deviceIdKey)
    localStorage.removeItem(authTokenKey)
    useLocalSettingsStore.setState({ syncEnabled: false })
    sessionStorage.removeItem(sessionStorageKey)
    cleanup()
  })

  it('mounts device queries only while sync is enabled and releases them when disabled', async () => {
    const db = getDb()
    await db.insert(devicesTable).values([
      { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
      { id: pendingDeviceId1, userId: 'user-1', name: 'Waiting Phone', trusted: 0, approvalPending: 1 },
    ])
    useLocalSettingsStore.setState({ syncEnabled: false })
    const powerSync = createPowerSyncMockWithReactivity({ tables: ['devices'] })
    const watchChanges = spyOn(powerSync, 'onChangeWithCallback')
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const prepareQuery = spyOn(SQLiteRemoteSession.prototype, 'prepareQuery')

    try {
      render(
        <DatabaseProvider db={db}>
          <PowerSyncContext.Provider value={powerSync as never}>
            <QueryClientProvider client={queryClient}>
              <HttpClientWrapper>
                <PendingDeviceModal />
              </HttpClientWrapper>
            </QueryClientProvider>
          </PowerSyncContext.Provider>
        </DatabaseProvider>,
      )
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(prepareQuery).not.toHaveBeenCalled()
      expect(watchChanges).not.toHaveBeenCalled()
      expect(screen.queryByText('New device waiting')).not.toBeInTheDocument()

      await act(async () => {
        useLocalSettingsStore.setState({ syncEnabled: true })
        await getClock().runAllAsync()
      })
      await waitForElement(() => screen.queryByText('Waiting Phone'))
      expect(screen.getByText('New device waiting')).toBeInTheDocument()
      expect(watchChanges).toHaveBeenCalledTimes(2)
      const signals = watchChanges.mock.calls.map(([, options]) => options.signal)
      expect(signals.every((signal) => signal?.aborted === false)).toBe(true)

      await act(async () => {
        useLocalSettingsStore.setState({ syncEnabled: false })
        await getClock().runAllAsync()
      })
      expect(screen.queryByText('New device waiting')).not.toBeInTheDocument()
      expect(signals.every((signal) => signal?.aborted === true)).toBe(true)
    } finally {
      cleanup()
      queryClient.clear()
      prepareQuery.mockRestore()
      watchChanges.mockRestore()
    }
  })

  it('does not render modal when there are no pending devices', async () => {
    const db = getDb()

    await db.insert(devicesTable).values([{ id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 }])

    renderWithReactivity(<PendingDeviceModal />, {
      tables: ['devices'],
      wrapper: HttpClientWrapper,
    })

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.queryByText('New device waiting')).not.toBeInTheDocument()
  })

  it('renders modal with device name when pending device exists', async () => {
    const db = getDb()

    await db.insert(devicesTable).values([
      { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
      {
        id: pendingDeviceId1,
        userId: 'user-1',
        name: 'My Phone',
        trusted: 0,
        approvalPending: 1,
        publicKey: 'pk-1',
        mlkemPublicKey: 'mlkem-pk-1',
      },
    ])

    renderWithReactivity(<PendingDeviceModal />, {
      tables: ['devices'],
      wrapper: HttpClientWrapper,
    })

    await waitForElement(() => screen.queryByText('New device waiting'))
    expect(screen.getByText('My Phone')).toBeInTheDocument()
    expect(screen.getByText('Waiting for approval')).toBeInTheDocument()
  })

  it('stays closed over the CLI approval page and opens once the user leaves it', async () => {
    await getDb()
      .insert(devicesTable)
      .values([
        { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
        { id: pendingDeviceId1, userId: 'user-1', name: 'My Phone', trusted: 0, approvalPending: 1 },
      ])

    renderWithReactivity(
      <>
        <PendingDeviceModal />
        <LeaveButton />
      </>,
      { tables: ['devices'], wrapper: providersAt('/device?user_code=ABCD1234') },
    )
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.queryByText('New device waiting')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }))

    await waitForElement(() => screen.queryByText('New device waiting'))
    expect(screen.getByText('My Phone')).toBeInTheDocument()
  })

  it('refuses approval from an unverified device, and keeps Deny', async () => {
    await markAKUnverified()
    await getDb()
      .insert(devicesTable)
      .values([
        { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
        {
          id: pendingDeviceId1,
          userId: 'user-1',
          name: 'My Phone',
          trusted: 0,
          approvalPending: 1,
          publicKey: 'pk-1',
          mlkemPublicKey: 'mlkem-pk-1',
        },
      ])

    renderWithReactivity(<PendingDeviceModal />, { tables: ['devices'], wrapper: HttpClientWrapper })

    await waitForElement(() =>
      screen.queryByText(
        "This device can't approve other devices because its encryption keys couldn't be verified. Approve from a device that was trusted before.",
      ),
    )
    const approve = screen.getByRole('button', { name: 'Approve' })
    expect(approve).toBeDisabled()
    expect(approve).toHaveAccessibleDescription(
      "This device can't approve other devices because its encryption keys couldn't be verified. Approve from a device that was trusted before.",
    )
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
  })

  // It can't approve, so it must not be held hostage until it denies.
  it('lets an unverified device close the prompt for that pending device', async () => {
    await markAKUnverified()
    await getDb()
      .insert(devicesTable)
      .values([
        { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
        { id: pendingDeviceId1, userId: 'user-1', name: 'My Phone', trusted: 0, approvalPending: 1, publicKey: 'pk-1' },
      ])

    renderWithReactivity(<PendingDeviceModal />, { tables: ['devices'], wrapper: HttpClientWrapper })

    await waitForElement(() => screen.queryByText('New device waiting'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    })
    expect(screen.queryByText('New device waiting')).toBeNull()
  })

  it('goes straight to the codes on Approve, and "Deny device" after a mismatch opens the deny confirmation', async () => {
    const db = getDb()
    setCachedSession({ user: { id: 'user-1' } })
    const ecdh = await generateKeyPair()
    const mlkem = generateMlKemKeyPair()
    // A reveal that does not open the commitment: the codes cannot match, as under a key substitution.
    const httpClient = createClient({
      prefixUrl: 'http://test-api.local',
      fetch: async (request) =>
        request instanceof Request && request.method === 'POST'
          ? new Response(null, { status: 204 })
          : Response.json({
              sessionId: '0'.repeat(32),
              commitment: 'c'.repeat(64),
              reveal: 'b'.repeat(64),
              expired: false,
            }),
    })
    const Wrapper = providersAt('/', httpClient)

    await db.insert(devicesTable).values([
      { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
      {
        id: pendingDeviceId1,
        userId: 'user-1',
        name: 'My Phone',
        trusted: 0,
        approvalPending: 1,
        publicKey: await exportPublicKey(ecdh.publicKey),
        mlkemPublicKey: exportMlKemPublicKey(mlkem.publicKey),
      },
    ])

    renderWithReactivity(<PendingDeviceModal />, { tables: ['devices'], wrapper: Wrapper })

    await waitForElement(() => screen.queryByText('New device waiting'))

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(screen.getByText('Which code is on the new device?')).toBeInTheDocument()

    await act(async () => {
      await getClock().tickAsync(1500)
    })
    await waitForElement(() => screen.queryByText("The codes didn't match"))

    fireEvent.click(screen.getByRole('button', { name: 'Deny device' }))
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.queryByText("The codes didn't match")).not.toBeInTheDocument()
    expect(screen.getByText('Deny this device?')).toBeInTheDocument()
  })

  it('keeps the opened recipient snapshot when its keys and the pending-device order change', async () => {
    const db = getDb()
    const ecdh = await generateKeyPair()
    const mlkem = generateMlKemKeyPair()
    await storeKeyPair(ecdh.privateKey, ecdh.publicKey, mlkem.publicKey, mlkem.secretKey)
    setCachedSession({ user: { id: 'user-1' } })
    const publicKey = await exportPublicKey(ecdh.publicKey)
    const mlkemPublicKey = exportMlKemPublicKey(mlkem.publicKey)
    const fingerprint = await createDeviceApprovalFingerprint({
      userId: 'user-1',
      deviceId: pendingDeviceId1,
      ecdhPublicKey: publicKey,
      mlkemPublicKey,
    })
    const requests: string[] = []
    const envelopeRequested = Promise.withResolvers<void>()
    const httpClient = createClient({
      prefixUrl: 'http://test-api.local',
      fetch: async (request) => {
        const path = new URL(request instanceof Request ? request.url : String(request)).pathname
        requests.push(path)
        if (path === '/devices/me/envelope') {
          envelopeRequested.resolve()
        }
        return Response.json({ error: 'Test stops at the envelope boundary' }, { status: 404 })
      },
    })
    const Wrapper = providersAt('/', httpClient)
    await db.insert(devicesTable).values([
      { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
      {
        id: pendingDeviceId1,
        userId: 'user-1',
        name: 'Original',
        trusted: 0,
        approvalPending: 1,
        publicKey,
        mlkemPublicKey,
      },
    ])
    renderWithReactivity(<PendingDeviceModal />, { tables: ['devices'], wrapper: Wrapper })
    await waitForElement(() => screen.queryByText('New device waiting'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
      await db
        .update(devicesTable)
        .set({ publicKey: 'replaced-ecdh', mlkemPublicKey: 'replaced-mlkem' })
        .where(eq(devicesTable.id, pendingDeviceId1))
      await db.insert(devicesTable).values({
        id: uuidv7(),
        userId: 'user-1',
        name: 'Another pending device',
        trusted: 0,
        approvalPending: 1,
        publicKey: 'another',
        mlkemPublicKey: 'another',
        createdAt: '2000-01-01T00:00:00Z',
      })
      await getClock().runAllAsync()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Use fingerprint instead' }))
    fireEvent.change(screen.getByLabelText('Device fingerprint'), { target: { value: fingerprint } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Approve' })))
    await act(async () => {
      // WebCrypto and IndexedDB progress in real time, independently of the fake clock.
      await envelopeRequested.promise
      await getClock().runAllAsync()
    })
    expect(await waitForElement(() => screen.queryByRole('alert'))).toHaveTextContent(
      "Couldn't approve this device. Please try again.",
    )
    expect(requests).toContain('/devices/me/envelope')
    expect(requests.filter((path) => path === '/devices/me/envelope')).toHaveLength(1)
  })

  it('keeps the deny confirmation accessible when the list of pending devices refreshes', async () => {
    const db = getDb()

    await db.insert(devicesTable).values([
      { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
      {
        id: pendingDeviceId1,
        userId: 'user-1',
        name: 'My Phone',
        trusted: 0,
        approvalPending: 1,
        publicKey: 'pk-1',
        mlkemPublicKey: 'mlkem-pk-1',
      },
    ])

    const { triggerChange } = renderWithReactivity(<PendingDeviceModal />, {
      tables: ['devices'],
      wrapper: HttpClientWrapper,
    })

    await waitForElement(() => screen.queryByText('New device waiting'))

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))

    for (const approvalPending of [0, 1]) {
      await act(async () => {
        await db.update(devicesTable).set({ approvalPending }).where(eq(devicesTable.id, pendingDeviceId1))
        triggerChange(['devices'])
        await getClock().runAllAsync()
      })
    }

    const confirmation = screen.getByRole('alertdialog', { name: 'Deny this device?' })
    expect(confirmation).toHaveAccessibleDescription(
      'This will deny the device access to your encrypted data. The device will need to set up sync again.',
    )
    expect(screen.queryByText('New device waiting')).toBeNull()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    fireEvent.click(cancel)
    expect(await waitForElement(() => screen.queryByRole('dialog'))).toHaveTextContent('My Phone')
  })

  it.each(['retry', 'cancel'])(
    'ignores Escape while denying a device and lets the user %s after an error',
    async (action) => {
      const db = getDb()
      const pending = { userId: 'user-1', trusted: 0, approvalPending: 1 }
      await db.insert(devicesTable).values([
        { id: currentDeviceId, userId: 'user-1', name: 'Current', trusted: 1 },
        { ...pending, id: pendingDeviceId1, name: 'Phone', createdAt: '2026-01-01T00:00:00Z' },
      ])
      const denial = Promise.withResolvers<void>()
      const deny = spyOn(encryption, 'denyDeviceWithProof')
        .mockReturnValueOnce(denial.promise)
        .mockResolvedValue(undefined)
      try {
        const { triggerChange } = renderWithReactivity(<PendingDeviceModal />, {
          tables: ['devices'],
          wrapper: HttpClientWrapper,
        })
        await waitForElement(() => screen.queryByText('Phone'))
        fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
        const confirmation = screen.getByRole('alertdialog')
        fireEvent.click(within(confirmation).getByRole('button', { name: 'Deny' }))
        fireEvent.keyDown(confirmation, { key: 'Escape' })
        await waitForElement(() => screen.queryByText('Denying…'))
        await act(async () => {
          await db.insert(devicesTable).values({
            ...pending,
            id: uuidv7(),
            name: 'Tablet',
            createdAt: '2026-01-02T00:00:00Z',
          })
          triggerChange(['devices'])
          await getClock().runAllAsync()
        })

        fireEvent.keyDown(confirmation, { key: 'Escape' })
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
        await act(async () => {
          denial.reject(new Error('Unable to deny this device'))
          await getClock().runAllAsync()
        })
        expect(screen.getByRole('alert')).toHaveTextContent('Unable to deny this device')

        if (action === 'retry') {
          fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
        } else {
          fireEvent.keyDown(confirmation, { key: 'Escape' })
        }
        await waitForElement(() => screen.queryByText('Tablet'))
        expect(deny).toHaveBeenCalledTimes(action === 'retry' ? 2 : 1)
        expect(deny).toHaveBeenLastCalledWith(expect.anything(), pendingDeviceId1)
        fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
        expect(within(screen.getByRole('alertdialog')).queryByRole('alert')).toBeNull()
      } finally {
        deny.mockRestore()
      }
    },
  )
})
