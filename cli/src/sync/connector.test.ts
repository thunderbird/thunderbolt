/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AbstractPowerSyncDatabase } from '@powersync/node'
import { afterEach, describe, expect, it } from 'bun:test'
import type { EncryptionCodec } from '../../../shared/e2ee-types.ts'
import type { AccountFetch } from '../provider-runtime/types.ts'
import { appVersionGateResponse } from '../update/test-fixtures.ts'
import { AppVersionUnsupportedError, resetAppVersionRejectionForTesting } from '../update/version-gate.ts'
import { createSyncConnector, type SyncConnectorDeps } from './connector.ts'
import { BackendRequestError } from './encryption-client.ts'

afterEach(resetAppVersionRejectionForTesting)

const session: SyncConnectorDeps['session'] = {
  backendUrl: 'https://api.test/v1',
  bearer: 'signed.jwt',
  deviceId: 'cli-1',
}

const codec: EncryptionCodec = {
  encode: async (value) => `__enc:${value}`,
  decode: async (value) => value,
}

type Routes = { token?: () => Response; upload?: () => Response; probe?: () => Response }

const harness = (routes: Routes, overrides: Partial<SyncConnectorDeps> = {}) => {
  const requests: Request[] = []
  const fetchFn: AccountFetch = async (input, init) => {
    const request = new Request(String(input), init)
    requests.push(request)
    if (request.url.endsWith('/powersync/token')) return routes.token?.() ?? new Response(null, { status: 500 })
    if (request.url.endsWith('/powersync/upload')) return routes.upload?.() ?? Response.json({ success: true })
    if (request.url.endsWith('/get-session')) return routes.probe?.() ?? new Response(null, { status: 401 })
    return new Response(null, { status: 404 })
  }
  const events = { revoked: 0, paused: [] as string[], staged: 0 }
  const connector = createSyncConnector({
    session,
    deviceName: 'Thunderbolt CLI',
    fetchFn,
    codec,
    hasStagedAK: async () => true,
    getPrimaryKeyId: async () => '0',
    stageKeyring: async () => {
      events.staged += 1
    },
    onRevoked: async () => {
      events.revoked += 1
    },
    onPaused: (reason) => events.paused.push(reason),
    ...overrides,
  })
  return { connector, requests, events }
}

const tokenOk = () =>
  Response.json({ token: 'ps.jwt', expiresAt: '2030-01-01T00:00:00.000Z', powerSyncUrl: 'https://ps.test' })
const failure = (status: number, code?: string) => () => Response.json({ code }, { status })

describe('fetchCredentials', () => {
  it('returns null without calling the backend when the CLI has no account key', async () => {
    const { connector, requests } = harness({ token: tokenOk }, { hasStagedAK: async () => false })

    expect(await connector.fetchCredentials()).toBeNull()
    expect(requests).toHaveLength(0)
  })

  it('fetches a token with the bearer and device headers', async () => {
    const { connector, requests } = harness({ token: tokenOk })

    const credentials = await connector.fetchCredentials()

    expect(credentials).toEqual({
      endpoint: 'https://ps.test',
      token: 'ps.jwt',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    })
    const [request] = requests
    expect(request?.method).toBe('GET')
    expect(request?.url).toBe('https://api.test/v1/powersync/token')
    expect(request?.headers.get('authorization')).toBe('Bearer signed.jwt')
    expect(request?.headers.get('x-device-id')).toBe('cli-1')
    expect(request?.headers.get('x-app-version')).toBeTruthy()
  })

  it.each([
    ['403 DEVICE_DISCONNECTED', failure(403, 'DEVICE_DISCONNECTED')],
    ['410', failure(410)],
  ])('runs the revoked reset on %s and rethrows', async (_name, token) => {
    const { connector, events } = harness({ token })

    await expect(connector.fetchCredentials()).rejects.toBeInstanceOf(BackendRequestError)
    expect(events.revoked).toBe(1)
    expect(events.paused).toEqual([])
  })

  it('runs the revoked reset on a 401 only when the session probe names the device revoked', async () => {
    const revoked = harness({ token: failure(401), probe: failure(403, 'DEVICE_DISCONNECTED') })
    await expect(revoked.connector.fetchCredentials()).rejects.toBeInstanceOf(BackendRequestError)
    expect(revoked.events.revoked).toBe(1)

    const expired = harness({ token: failure(401), probe: failure(401) })
    await expect(expired.connector.fetchCredentials()).rejects.toBeInstanceOf(BackendRequestError)
    expect(expired.events.revoked).toBe(0)
    expect(expired.events.paused).toEqual([expect.stringContaining('/login')])
  })

  it.each(['DEVICE_NOT_TRUSTED', 'DEVICE_NOT_BOUND'])(
    'disconnects the session on %s without a revoke',
    async (code) => {
      const { connector, events } = harness({ token: failure(403, code) })

      await expect(connector.fetchCredentials()).rejects.toBeInstanceOf(BackendRequestError)
      expect(events.paused).toEqual([expect.stringContaining('/sync on')])
      expect(events.revoked).toBe(0)
    },
  )

  it('surfaces the app-version gate as AppVersionUnsupportedError', async () => {
    const { connector, events } = harness({ token: () => appVersionGateResponse() })

    await expect(connector.fetchCredentials()).rejects.toBeInstanceOf(AppVersionUnsupportedError)
    expect(events.revoked).toBe(0)
    expect(events.paused).toEqual([expect.stringContaining('thunderbolt update')])
  })
})

type Crud = { op: string; table: string; id: string; opData?: Record<string, unknown> }

const fakeDatabase = (crud: Crud[]) => {
  const state = { completed: 0 }
  const database = {
    currentStatus: { hasSynced: true },
    getNextCrudTransaction: async () => ({
      crud,
      complete: async () => {
        state.completed += 1
      },
    }),
  }
  return { database: database as unknown as AbstractPowerSyncDatabase, state }
}

const message: Crud = { op: 'PUT', table: 'chat_messages', id: 'm1', opData: { content: 'hello', role: 'user' } }

describe('uploadData', () => {
  it('encrypts the mapped columns, PUTs the operations and completes the transaction', async () => {
    const { connector, requests } = harness({})
    const { database, state } = fakeDatabase([message])

    await connector.uploadData(database)

    const [request] = requests
    expect(request?.method).toBe('PUT')
    expect(request?.url).toBe('https://api.test/v1/powersync/upload')
    const body = (await request?.json()) as { operations: { data?: Record<string, unknown> }[] }
    expect(body.operations).toHaveLength(1)
    expect(body.operations[0]?.data?.content).toBe('__enc:hello')
    expect(body.operations[0]?.data?.role).toBe('user')
    expect(state.completed).toBe(1)
  })

  it('does nothing when the queue is empty', async () => {
    const { connector, requests } = harness({})
    const database = { getNextCrudTransaction: async () => null } as unknown as AbstractPowerSyncDatabase

    await connector.uploadData(database)

    expect(requests).toHaveLength(0)
  })

  it('defers with one keyring attempt and no request while there is no primary key id', async () => {
    const { connector, requests, events } = harness({}, { getPrimaryKeyId: async () => null })
    const { database, state } = fakeDatabase([message])

    await expect(connector.uploadData(database)).rejects.toThrow('deferring the upload')

    expect(events.staged).toBe(1)
    expect(requests).toHaveLength(0)
    expect(state.completed).toBe(0)
  })

  it('uploads once the keyring attempt adopts a primary key id', async () => {
    let primary: string | null = null
    const { connector, requests, events } = harness(
      {},
      {
        getPrimaryKeyId: async () => primary,
        stageKeyring: async () => {
          events.staged += 1
          primary = '0'
        },
      },
    )
    const { database, state } = fakeDatabase([message])

    await connector.uploadData(database)

    expect(events.staged).toBe(1)
    expect(requests).toHaveLength(1)
    expect(state.completed).toBe(1)
  })

  it.each([
    ['a 410', { upload: failure(410) }],
    ['a 401 the probe confirms', { upload: failure(401), probe: failure(403, 'DEVICE_DISCONNECTED') }],
  ])('runs the revoked reset when the upload gets %s', async (_name, routes) => {
    const { connector, events } = harness(routes)
    const { database, state } = fakeDatabase([message])

    await expect(connector.uploadData(database)).rejects.toBeInstanceOf(BackendRequestError)

    expect(events.revoked).toBe(1)
    expect(state.completed).toBe(0)
  })

  it('leaves the transaction open and runs the revoked reset when the upload says revoked', async () => {
    const { connector, events } = harness({ upload: failure(403, 'DEVICE_DISCONNECTED') })
    const { database, state } = fakeDatabase([message])

    await expect(connector.uploadData(database)).rejects.toBeInstanceOf(BackendRequestError)

    expect(events.revoked).toBe(1)
    expect(state.completed).toBe(0)
  })
})
