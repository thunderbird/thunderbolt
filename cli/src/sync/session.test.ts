/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PowerSyncDatabase } from '@powersync/node'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResolvedAccountCredential, SessionCredential } from '../provider-runtime/types.ts'
import type { createDeviceKeys } from './device-keys.ts'
import { createSyncSession } from './session.ts'
import { storeSyncState } from './sync-state.ts'

const session: SessionCredential = {
  type: 'session',
  backendUrl: 'https://api.test/v1',
  bearer: 'bearer',
  deviceId: 'cli-1',
  userCacheSecret: new Uint8Array(32),
}

type FakePowerSync = PowerSyncDatabase & { readonly controlWraps: () => number }

/** Enough of the database for the session: the adapter `installDecryption` wraps, and the status reads. */
const fakePowerSync = (): FakePowerSync => {
  let wraps = 0
  let control = async () => ''
  const adapter = {
    get control() {
      return control
    },
    set control(wrapped: () => Promise<string>) {
      wraps += 1
      control = wrapped
    },
  }
  return {
    bucketStorageAdapter: adapter,
    controlWraps: () => wraps,
    currentStatus: { lastSyncedAt: new Date('2026-01-02T03:04:05Z') },
    getUploadQueueStats: async () => ({ count: 3 }),
    connect: async () => {},
    disconnect: async () => {},
    watch: () => () => {},
  } as unknown as FakePowerSync
}

describe('createSyncSession', () => {
  const previousHome = process.env.THUNDERBOLT_HOME
  let home: string
  let output: string[]

  const makeSession = (powerSync: PowerSyncDatabase, credential: ResolvedAccountCredential | null) =>
    createSyncSession({
      powerSync,
      lockPath: join(home, 'db', 'sync.lock'),
      resolveCredential: async () => credential,
      write: (text) => output.push(text),
    })

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'tb-sync-session-'))
    await mkdir(join(home, 'db'), { recursive: true })
    process.env.THUNDERBOLT_HOME = home
    output = []
  })

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.THUNDERBOLT_HOME
    else process.env.THUNDERBOLT_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })

  it('reports a stopped engine from the database before anything started', async () => {
    const status = await makeSession(fakePowerSync(), session).status()

    expect(status).toEqual({
      state: 'stopped',
      lockedByOtherSession: false,
      lastSyncedAt: new Date('2026-01-02T03:04:05Z'),
      pendingUploads: 3,
    })
  })

  it('stopping before a start is a no-op', async () => {
    await makeSession(fakePowerSync(), session).stop()
    expect(output).toEqual([])
  })

  it('installs decryption once, however often it starts', async () => {
    const powerSync = fakePowerSync()
    const sync = makeSession(powerSync, session)

    expect(await sync.start(session, 'user-1')).toBe('no-keys')
    expect(await sync.start(session, 'user-1')).toBe('no-keys')
    expect(powerSync.controlWraps()).toBe(1)
  })

  it('auto-starts when sync.json says it is on, and says so when there is no account key', async () => {
    await storeSyncState({ enabled: true, userId: 'user-1' })
    const powerSync = fakePowerSync()

    await makeSession(powerSync, session).autoStart()

    expect(powerSync.controlWraps()).toBe(1)
    expect(output.join('')).toContain('no account key yet')
  })

  it('cancels a start that a stop overtakes', async () => {
    const powerSync = fakePowerSync()
    const sync = makeSession(powerSync, session)

    const started = sync.start(session, 'user-1')
    await sync.stop()

    expect(await started).toBe('cancelled')
    expect(powerSync.controlWraps()).toBe(0)
  })

  it('serializes overlapping starts so only the last engine is left', async () => {
    const powerSync = fakePowerSync()
    const sync = makeSession(powerSync, session)

    const outcomes = await Promise.all([sync.start(session, 'user-1'), sync.start(session, 'user-1')])

    expect(outcomes).toEqual(['no-keys', 'no-keys'])
    expect(powerSync.controlWraps()).toBe(1)
  })

  describe('with an approved device', () => {
    const approvedKeys = {
      keys: {
        getAK: async () => ({}) as CryptoKey,
        getDEK: async () => null,
        getPrimaryKeyId: async () => '0',
        getKeyVersion: async () => 1,
      },
      createApproval: () => ({ stageKeyring: async () => {}, refreshAK: async () => {} }),
    } as unknown as ReturnType<typeof createDeviceKeys>

    const startApproved = async (tokenStatus: number, tokenCode: string) => {
      const revoked: string[] = []
      const calls: string[] = []
      let watcher: { onResult: (result: { rows: { _array: unknown[] } }) => void } | undefined
      let connector: { fetchCredentials: () => Promise<unknown> } | undefined
      const powerSync = {
        ...fakePowerSync(),
        connect: async (given: typeof connector) => {
          connector = given
        },
        disconnect: async () => {
          calls.push('disconnect')
        },
        watch: (_sql: string, _params: unknown[], handler: typeof watcher) => {
          watcher = handler
        },
      } as unknown as PowerSyncDatabase
      const sync = createSyncSession({
        powerSync,
        keys: approvedKeys,
        lockPath: join(home, 'db', 'sync.lock'),
        fetchFn: async (input) =>
          String(input).endsWith('/encryption/canary')
            ? Response.json({ key_version: 1 })
            : Response.json({ code: tokenCode }, { status: tokenStatus }),
        onRevoked: async (deviceId) => {
          revoked.push(deviceId)
        },
        write: (text) => output.push(text),
      })
      expect(await sync.start(session, 'user-1')).toBe('started')
      return { sync, revoked, calls, watcher: () => watcher, connector: () => connector }
    }

    it('wipes the revoked device when the devices row says revoked', async () => {
      const { sync, revoked, watcher } = await startApproved(500, 'x')

      watcher()?.onResult({ rows: { _array: [{ revoked_at: '2026-12-01T00:00:00Z' }] } })
      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(revoked).toEqual(['cli-1'])
      await sync.stop()
    })

    it('stops syncing and says why when the backend pauses it', async () => {
      const { sync, calls, connector } = await startApproved(403, 'DEVICE_NOT_TRUSTED')

      await expect(connector()?.fetchCredentials()).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(output.join('')).toContain('Sync paused: this CLI is not approved')
      expect(calls).toContain('disconnect')
      await sync.stop()
    })
  })

  it('says so when auto-start fails', async () => {
    await storeSyncState({ enabled: true, userId: 'user-1' })
    const powerSync = { ...fakePowerSync(), bucketStorageAdapter: undefined } as unknown as PowerSyncDatabase

    await makeSession(powerSync, session).autoStart()

    expect(output.join('')).toContain('Sync could not start:')
    expect(output.join('')).toContain('Run /sync on to try again.')
  })

  it.each([
    ['sync.json is missing', null],
    ['sync is off', { enabled: false, userId: 'user-1' }],
  ] as const)('stays quiet when %s', async (_case, state) => {
    if (state !== null) await storeSyncState(state)
    const powerSync = fakePowerSync()

    await makeSession(powerSync, session).autoStart()

    expect(powerSync.controlWraps()).toBe(0)
    expect(output).toEqual([])
  })

  it.each([
    ['nobody is signed in', null],
    ['only a personal access token exists', { type: 'pat', backendUrl: 'https://api.test/v1', token: 'pat' }],
  ] as const)('stays quiet when %s', async (_case, credential) => {
    await storeSyncState({ enabled: true, userId: 'user-1' })
    const powerSync = fakePowerSync()

    await makeSession(powerSync, credential).autoStart()

    expect(powerSync.controlWraps()).toBe(0)
    expect(output).toEqual([])
  })
})
