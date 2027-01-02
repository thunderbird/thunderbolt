/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { modelsSecretsTable, modelsTable } from '@/db/tables'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { PowerSyncDatabaseImpl } from './database'
import { powersyncCredentialsInvalid } from './connector'
import * as syncTracker from './sync-tracker'
import * as dbEncryption from '@/db/encryption'
import * as cryptoModule from '@/crypto'
import { clearAuthToken, setAuthToken } from '@/lib/auth-token'
import { handleAppVersionUnsupported, resetAppVersionBlockedForTesting } from '@/lib/app-version-unsupported'
import { clearAllKeys, generateAK, generateDEK, storeAK, storeDEK, wrapDEK } from '@/crypto'
import { WASQLiteVFS } from '@powersync/web'
import type { CommonPowerSyncDatabase, QueryResult } from '@powersync/common'

const { getPowerSyncDatabaseConfig, getPowerSyncOptions, shouldUseOpfs, waitForOwnDeviceRow } =
  await import('./database')

/** A complete keyring: an AK and one wrapped DEK, so the connect gate passes. */
const provisionKeyring = async () => {
  const ak = await generateAK()
  await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
  await storeDEK('0', await wrapDEK(await generateDEK(true), ak, '0'))
}

describe('getPowerSyncDatabaseConfig', () => {
  it('returns default for web + Chrome', () => {
    expect(getPowerSyncDatabaseConfig('web', 'chrome')).toBe('default')
  })

  it('returns default for web + Edge', () => {
    expect(getPowerSyncDatabaseConfig('web', 'edge')).toBe('default')
  })

  it('returns default for web + Firefox', () => {
    expect(getPowerSyncDatabaseConfig('web', 'firefox')).toBe('default')
  })

  it('returns safari-tauri for web + Safari', () => {
    expect(getPowerSyncDatabaseConfig('web', 'safari')).toBe('safari-tauri')
  })

  it('returns safari-tauri for Tauri iOS', () => {
    expect(getPowerSyncDatabaseConfig('ios', 'unknown')).toBe('safari-tauri')
  })

  it('returns safari-tauri for Tauri macOS', () => {
    expect(getPowerSyncDatabaseConfig('macos', 'unknown')).toBe('safari-tauri')
  })

  it('returns safari-tauri for Tauri Android', () => {
    expect(getPowerSyncDatabaseConfig('android', 'unknown')).toBe('safari-tauri')
  })

  it('returns default for web + unknown browser (non-Safari)', () => {
    expect(getPowerSyncDatabaseConfig('web', 'unknown')).toBe('default')
  })
})

describe('getPowerSyncOptions', () => {
  describe('default config (web + non-Safari)', () => {
    it('stores the database on OPFS with OPFSCoopSyncVFS', () => {
      const options = getPowerSyncOptions('opfs/thunderbolt-sync.db', 'default', true)
      expect(options.database).toEqual({ dbFilename: 'thunderbolt-sync.db', vfs: WASQLiteVFS.OPFSCoopSyncVFS })
      expect(options.schema).toBeDefined()
    })

    it('keeps IndexedDB when OPFS is not used', () => {
      const options = getPowerSyncOptions('opfs/thunderbolt-sync.db', 'default', false)
      expect(options.database).toEqual({ dbFilename: 'thunderbolt-sync.db', vfs: WASQLiteVFS.IDBBatchAtomicVFS })
    })

    it.each([
      ['default', WASQLiteVFS.IDBBatchAtomicVFS],
      ['safari-tauri', WASQLiteVFS.InMemoryVfs],
    ] as const)('without OPFS (%s), keeps each slot under its own name in %s (THU-963)', (config, vfs) => {
      const a = getPowerSyncOptions('thunderbolt-sync-a.db', config, false).database
      const b = getPowerSyncOptions('thunderbolt-sync-b.db', config, false).database
      expect(a).toMatchObject({ dbFilename: 'thunderbolt-sync-a.db', vfs })
      expect(b).toMatchObject({ dbFilename: 'thunderbolt-sync-b.db', vfs })
    })

    it('extracts dbFilename from path with slashes', () => {
      const options = getPowerSyncOptions('foo/bar/baz.db', 'default', true)
      expect(options.database.dbFilename).toBe('baz.db')
    })

    it('uses path as dbFilename when no slashes', () => {
      const options = getPowerSyncOptions('thunderbolt.db', 'default', true)
      expect(options.database.dbFilename).toBe('thunderbolt.db')
    })

    it('does not include flags', () => {
      const options = getPowerSyncOptions('thunderbolt.db', 'default', true)
      expect(options).not.toHaveProperty('flags')
    })

    it('always includes the custom SharedWorker', () => {
      const options = getPowerSyncOptions('thunderbolt.db', 'default', true)
      expect(options).toHaveProperty('sync')
      expect(options.sync).toHaveProperty('worker')
    })
  })

  describe('safari-tauri config', () => {
    type SafariTauriDatabase = { dbFilename: string; vfs: WASQLiteVFS; enableMultiTabs: boolean; worker: string }
    const databaseOf = (options: ReturnType<typeof getPowerSyncOptions>) => options.database as SafariTauriDatabase

    it("opens OPFSCoopSyncVFS in PowerSync's prebuilt worker from an absolute path (tauri:// safe)", () => {
      const database = databaseOf(getPowerSyncOptions('opfs/thunderbolt-sync.db', 'safari-tauri', true))
      expect(database.dbFilename).toBe('thunderbolt-sync.db')
      expect(database.vfs).toBe(WASQLiteVFS.OPFSCoopSyncVFS)
      expect(database.worker).toBe('/@powersync/worker.js')
    })

    it('enables multi-tab sync selection and provides a dedicated sync worker factory', () => {
      const options = getPowerSyncOptions('thunderbolt.db', 'safari-tauri', true)
      // enableMultiTabs: true selects the off-thread SharedWebStreamingSyncImplementation.
      expect(databaseOf(options).enableMultiTabs).toBe(true)
      expect(options).not.toHaveProperty('flags')
      expect(typeof (options.sync as { worker: () => unknown }).worker).toBe('function')
    })

    it('points the database worker at a file the copy-assets step publishes', () => {
      // vite.config.ts copies `@powersync/web/dist/worker` to `/@powersync/`.
      const { worker } = databaseOf(getPowerSyncOptions('thunderbolt-sync.db', 'safari-tauri', true))
      const workerDir = resolve(import.meta.dir, '../../../node_modules/@powersync/web/dist/worker')
      expect(existsSync(resolve(workerDir, worker.replace('/@powersync/', '')))).toBe(true)
    })

    it('extracts dbFilename from path correctly', () => {
      const options = getPowerSyncOptions('foo/bar/thunderbolt-sync.db', 'safari-tauri', true)
      expect(databaseOf(options).dbFilename).toBe('thunderbolt-sync.db')
    })

    it.each([
      ['web', WASQLiteVFS.InMemoryVfs],
      ['ios', WASQLiteVFS.InMemoryVfs],
      ['linux', WASQLiteVFS.IDBBatchAtomicVFS],
    ] as const)('without OPFS on %s, keeps the database in %s, syncing in the tab', (platform, vfs) => {
      // Without OPFS `getDatabasePath` gives the bare filename. With multi-tab on, PowerSync would
      // open the fallback database in a SharedWorker.
      const database = databaseOf(getPowerSyncOptions('thunderbolt-sync.db', 'safari-tauri', false, platform))
      expect(database.vfs).toBe(vfs)
      expect(database.enableMultiTabs).toBe(false)
      expect(database.worker).toBe('/@powersync/worker.js')
    })
  })

  it.each([
    ['default', true],
    ['default', false],
    ['safari-tauri', true],
    ['safari-tauri', false],
  ] as const)('keeps %s database options cloneable (opfs: %p)', (config, useOpfs) => {
    // PowerSync posts the database options to the sync worker; a function in them fails sync init.
    const options = getPowerSyncOptions('thunderbolt-sync.db', config, useOpfs)
    expect(() => structuredClone(options.database)).not.toThrow()
  })
})

describe('shouldUseOpfs', () => {
  const idbWith = (...names: string[]) => ({ databases: async () => names.map((name) => ({ name, version: 1 })) })
  const opfsWith = (...names: string[]) => ({
    getFileHandle: async (name: string) => {
      if (!names.includes(name)) {
        throw new DOMException('not found', 'NotFoundError')
      }
      return {} as FileSystemFileHandle
    },
  })
  const path = 'app/thunderbolt-sync.db'

  it('uses OPFS on a default-config device with no database yet', async () => {
    expect(await shouldUseOpfs(path, 'default', { opfsRoot: opfsWith(), idb: idbWith('thunderbolt-keys') })).toBe(true)
  })

  it('keeps a default-config device whose data already lives in IndexedDB there', async () => {
    const storage = { opfsRoot: opfsWith(), idb: idbWith('thunderbolt-sync.db') }
    expect(await shouldUseOpfs(path, 'default', storage)).toBe(false)
  })

  it('uses OPFS once its database file exists, even while the IndexedDB database lingers', async () => {
    const storage = { opfsRoot: opfsWith('thunderbolt-sync.db'), idb: idbWith('thunderbolt-sync.db') }
    expect(await shouldUseOpfs(path, 'default', storage)).toBe(true)
  })

  it('keeps IndexedDB when the browser cannot list its databases', async () => {
    const storage = { opfsRoot: opfsWith(), idb: {} as Pick<IDBFactory, 'databases'> }
    expect(await shouldUseOpfs(path, 'default', storage)).toBe(false)
  })

  it('never uses OPFS when it is unavailable', async () => {
    expect(await shouldUseOpfs(':memory:', 'default')).toBe(false)
    expect(await shouldUseOpfs(':memory:', 'safari-tauri')).toBe(false)
  })

  it('always uses OPFS on Safari web and Apple Tauri builds when available, whatever IndexedDB holds', async () => {
    for (const platform of ['web', 'macos', 'ios'] as const) {
      expect(await shouldUseOpfs(path, 'safari-tauri', { idb: idbWith('thunderbolt-sync.db') }, platform)).toBe(true)
    }
  })

  it('keeps a Tauri Linux device whose data lives in IndexedDB there once OPFS appears', async () => {
    const storage = { opfsRoot: opfsWith(), idb: idbWith('thunderbolt-sync.db') }
    expect(await shouldUseOpfs(path, 'safari-tauri', storage, 'linux')).toBe(false)
  })

  it.each([
    ['an OPFS database file exists', opfsWith('thunderbolt-sync.db'), idbWith('thunderbolt-sync.db')],
    ['there is no database yet', opfsWith(), idbWith('thunderbolt-keys')],
  ])('uses OPFS on Tauri Linux when %s', async (_, opfsRoot, idb) => {
    expect(await shouldUseOpfs(path, 'safari-tauri', { opfsRoot, idb }, 'linux')).toBe(true)
  })
})

describe('waitForOwnDeviceRow', () => {
  type Reads = { params?: unknown[]; count: number }

  afterEach(() => {
    localStorage.removeItem('thunderbolt_device_id')
  })

  const fakePowerSync = (rowCounts: number[], reads: Reads) =>
    ({
      watch: async function* (_sql: string, params: unknown[]) {
        reads.params = params
        for (const length of rowCounts) {
          reads.count++
          yield { array: Array.from({ length }, () => ({})) } as QueryResult
        }
      },
    }) as unknown as CommonPowerSyncDatabase

  it("waits past empty results for this device's row", async () => {
    localStorage.setItem('thunderbolt_device_id', 'device-1')
    const reads: Reads = { count: 0 }

    await waitForOwnDeviceRow(fakePowerSync([0, 0, 1, 1], reads), new AbortController().signal)

    expect(reads).toEqual({ params: ['device-1'], count: 3 })
  })

  it('returns when the watch ends without the row', async () => {
    const reads: Reads = { count: 0 }

    await waitForOwnDeviceRow(fakePowerSync([0], reads), new AbortController().signal)

    expect(reads.count).toBe(1)
  })
})

describe('full sync log', () => {
  type StatusListener = { statusChanged?: (status: { lastSyncedAt?: Date }) => void }
  type WithFullSyncLog = { logFullSyncWhenReady: (connectStartedAt: number) => void; stopFullSyncLog: () => void }

  const setup = (currentStatus: { lastSyncedAt?: Date }) => {
    const listeners = new Set<StatusListener>()
    const powerSync = {
      currentStatus,
      registerListener: (listener: StatusListener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync })
    const emit = (lastSyncedAt: Date) => listeners.forEach((listener) => listener.statusChanged?.({ lastSyncedAt }))
    return { listeners, emit, internals: database as unknown as WithFullSyncLog }
  }

  const fullSyncLogs = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([message]) => String(message).includes('Full sync complete'))

  let info: ReturnType<typeof spyOn<Console, 'info'>>
  beforeEach(() => {
    info = spyOn(console, 'info').mockImplementation(() => {})
  })
  afterEach(() => {
    info.mockRestore()
  })

  it('does not log for a sync that finished before the connect started', () => {
    const { internals, listeners, emit } = setup({ lastSyncedAt: new Date(Date.now() - 60_000) })
    internals.logFullSyncWhenReady(performance.now())
    emit(new Date(Date.now() - 60_000))
    expect(fullSyncLogs(info)).toHaveLength(0)
    expect(listeners.size).toBe(1)
  })

  it('logs once when a fresh sync lands, then disposes its listener', () => {
    const { internals, listeners, emit } = setup({})
    internals.logFullSyncWhenReady(performance.now())
    emit(new Date(Date.now() + 1_000))
    emit(new Date(Date.now() + 2_000))
    expect(fullSyncLogs(info)).toHaveLength(1)
    expect(listeners.size).toBe(0)
  })

  it('replaces a still-pending listener so one sync logs once', () => {
    const { internals, listeners, emit } = setup({})
    internals.logFullSyncWhenReady(performance.now())
    internals.logFullSyncWhenReady(performance.now())
    expect(listeners.size).toBe(1)
    emit(new Date(Date.now() + 1_000))
    expect(fullSyncLogs(info)).toHaveLength(1)
  })

  it('drops the pending listener when asked to stop', () => {
    const { internals, listeners } = setup({})
    internals.logFullSyncWhenReady(performance.now())
    internals.stopFullSyncLog()
    expect(listeners.size).toBe(0)
  })
})

describe('PowerSync connection ownership', () => {
  const makeDatabase = () => {
    const connecting = Promise.withResolvers<void>()
    const disconnecting = Promise.withResolvers<void>()
    const events: string[] = []
    const powerSync = {
      currentStatus: { hasSynced: true },
      registerListener: () => () => {},
      connect: mock(async () => {
        events.push('connect')
        await connecting.promise
      }),
      disconnect: mock(async () => {
        events.push('disconnect')
        await disconnecting.promise
      }),
      disconnectAndClear: mock(async () => {
        events.push('clear')
      }),
      close: mock(async () => {
        events.push('close')
      }),
    }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: {} })
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', syncEnabled: true })
    return { database, connecting, disconnecting, powerSync, events }
  }

  /**
   * Resolves once native connect has started; the keyring check ahead of it reads IndexedDB, so it is
   * not one tick away. Bounded, because `test:ci` allows each test an hour: a connect that never
   * starts must fail here, not hang the job.
   */
  const nativeConnectStarted = async (powerSync: { connect: { mock: { calls: unknown[] } } }) => {
    for (let turns = 0; powerSync.connect.mock.calls.length === 0 && turns < 2_000; turns++) {
      await Bun.sleep(0)
    }
    expect(powerSync.connect.mock.calls.length).toBeGreaterThan(0)
  }

  let originalSettings: ReturnType<typeof useLocalSettingsStore.getState>
  beforeEach(async () => {
    originalSettings = useLocalSettingsStore.getState()
    await provisionKeyring()
  })
  afterEach(async () => {
    useLocalSettingsStore.setState(originalSettings)
    await clearAllKeys()
  })

  it('keeps standalone storage offline even with a stale enabled preference', async () => {
    const { database, powerSync } = makeDatabase()
    useLocalSettingsStore.setState({ cloudUrl: '' })
    await database.connectToSync()
    expect(powerSync.connect).not.toHaveBeenCalled()
    expect(database.isConnected).toBe(false)
    await database.close()
  })

  it('coalesces overlapping connects before native connect has settled', async () => {
    const { database, connecting, powerSync } = makeDatabase()
    const first = database.connectToSync()
    const second = database.connectToSync()
    await nativeConnectStarted(powerSync)
    expect(powerSync.connect).toHaveBeenCalledTimes(1)
    connecting.resolve()
    await Promise.all([first, second])
    expect(powerSync.connect).toHaveBeenCalledTimes(1)
    await database.close()
    expect(database.isConnected).toBe(false)
  })

  it('orders disable then enable while the native disconnect is pending', async () => {
    const { database, connecting, disconnecting, events } = makeDatabase()
    connecting.resolve()
    await database.connectToSync()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
    const disabling = database.disconnectFromSync()
    await Promise.resolve()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    const enabling = database.connectToSync()
    disconnecting.resolve()
    await Promise.all([disabling, enabling])
    expect(events).toEqual(['connect', 'disconnect', 'connect'])
    expect(database.isConnected).toBe(true)
    await database.close()
  })

  it('drains startup before closing and cannot reconnect the disposed database', async () => {
    const { database, connecting, events, powerSync } = makeDatabase()
    const opening = database.connectToSync()
    await nativeConnectStarted(powerSync)
    const closing = database.close()
    expect(events).toEqual(['connect'])
    connecting.resolve()
    await Promise.all([opening, closing])
    await database.connectToSync()
    expect(events).toEqual(['connect', 'clear', 'close'])
    expect(database.isConnected).toBe(false)
  })

  it('coalesces reconnect requests while a native disconnect is in flight', async () => {
    const { database, connecting, disconnecting, events } = makeDatabase()
    connecting.resolve()
    await database.connectToSync()
    const first = database.reconnect()
    await Promise.resolve()
    await database.reconnect()
    expect(events).toEqual(['connect', 'disconnect'])
    disconnecting.resolve()
    await first
    expect(events).toEqual(['connect', 'disconnect', 'connect'])
    expect(database.isConnected).toBe(true)
    await database.close()
  })

  it('disconnects when sync is disabled while native connect is pending', async () => {
    const { database, powerSync, connecting, disconnecting, events } = makeDatabase()
    const opening = database.connectToSync()
    // Disable only once the native connect is pending; earlier, the connect is still reading the key store.
    await nativeConnectStarted(powerSync)
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
    const disabling = database.disconnectFromSync()
    connecting.resolve()
    disconnecting.resolve()
    await Promise.all([opening, disabling])
    expect(events).toEqual(['connect', 'disconnect'])
    expect(database.isConnected).toBe(false)
    await database.close()
  })

  it('does not poison the queue when native cleanup rejects', async () => {
    const { database, powerSync, events } = makeDatabase()
    powerSync.disconnectAndClear.mockRejectedValueOnce(new Error('storage busy'))
    await expect(database.close()).rejects.toThrow('storage busy')
    await database.close()
    expect(events).toEqual(['clear', 'close'])
    expect(database.powerSyncInstance).toBeNull()
  })
})

describe('credential binding before sync', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
    await clearAllKeys()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
  })

  it('binds a key saved by an older version before sync can move its model', async () => {
    const db = getDb()
    await db.insert(modelsTable).values({
      id: 'model-1',
      provider: 'custom',
      name: 'Mine',
      model: 'llama',
      url: 'https://llm.example.com/v1',
    })
    await db.insert(modelsSecretsTable).values({ modelId: 'model-1', apiKey: 'sk-legacy' })
    const boundAtConnect: Array<string | null | undefined> = []
    const powerSync = {
      registerListener: () => () => {},
      connect: mock(async () => {
        const secret = await db.select().from(modelsSecretsTable).where(eq(modelsSecretsTable.modelId, 'model-1')).get()
        boundAtConnect.push(secret?.url)
      }),
    }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: db })
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)

    await database.connectAfterBindingCredentials()

    expect(boundAtConnect).toEqual(['https://llm.example.com/v1'])
  })

  it('never opens the stream on a device with no keyring, and keeps the sync preference', async () => {
    await clearAllKeys()
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)

    await database.connectAfterBindingCredentials()

    expect(powerSync.connect).not.toHaveBeenCalled()
    // Kept on so the re-enrollment prompt can still offer recovery.
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)
  })

  it('still connects with an AK and no wrapped DEKs, so the codec key request can restore them', async () => {
    await clearAllKeys()
    await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)

    await database.connectAfterBindingCredentials()

    expect(powerSync.connect).toHaveBeenCalled()
  })

  it('still asks about the session while refusing a keyless connect, so a 401 prompts sign-in', async () => {
    await clearAllKeys()
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', syncEnabled: true })
    setAuthToken('test-auth-token')
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 401 }))
    let requested: string[]
    // The probe runs outside the sync queue, so the connect resolves before it answers.
    const invalid = Promise.withResolvers<string>()
    const onInvalid = (event: Event) => invalid.resolve((event as CustomEvent<{ reason: string }>).detail.reason)
    window.addEventListener(powersyncCredentialsInvalid, onInvalid)

    try {
      await database.connectAfterBindingCredentials()
      // Raced against a deadline so a probe that never reports fails the test instead of hanging it.
      expect(await Promise.race([invalid.promise, Bun.sleep(2_000).then(() => 'no rejection reported')])).toBe(
        'session_expired',
      )
    } finally {
      window.removeEventListener(powersyncCredentialsInvalid, onInvalid)
      requested = fetchSpy.mock.calls.map(([url]) => String(url))
      fetchSpy.mockRestore()
      clearAuthToken()
    }

    expect(powerSync.connect).not.toHaveBeenCalled()
    expect(requested).toEqual(['https://cloud.example.com/v1/encryption/canary'])
  })

  it('does not hold the sync queue while the keyless canary probe stalls', async () => {
    await clearAllKeys()
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', syncEnabled: true })
    setAuthToken('test-auth-token')
    const fetchSpy = spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}))

    try {
      await database.connectAfterBindingCredentials()
      // A later queued operation still runs while the probe's response never arrives.
      await provisionKeyring()
      await database.connectToSync()
    } finally {
      fetchSpy.mockRestore()
      clearAuthToken()
    }

    expect(powerSync.connect).toHaveBeenCalledTimes(1)
  })

  /** A database whose boot binding stays pending until the returned `binding` resolves. */
  const makeBindingDatabase = () => {
    const powerSync = {
      registerListener: () => () => {},
      connect: mock(async () => {}),
      disconnectAndClear: mock(async () => {}),
      close: mock(async () => {}),
    }
    const database = new PowerSyncDatabaseImpl()
    const binding = Promise.withResolvers<void>()
    Object.assign(database, { powerSync, _db: getDb(), bindCredentials: () => binding.promise })
    return { database, powerSync, binding }
  }

  it('defers a connect requested mid-binding to the boot connect that follows it', async () => {
    const { database, powerSync, binding } = makeBindingDatabase()
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)

    const booting = database.connectAfterBindingCredentials()
    // A keys-sync announcement or `resumeSync` mid-boot: settles without opening the stream.
    await database.connectToSync()
    expect(powerSync.connect).not.toHaveBeenCalled()

    binding.resolve()
    await booting
    expect(powerSync.connect).toHaveBeenCalledTimes(1)
  })

  it('skips a reconnect requested mid-binding instead of recording it as failed', async () => {
    const { database, powerSync, binding } = makeBindingDatabase()
    const disconnect = mock(async () => {})
    Object.assign(powerSync, { disconnect })
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    const trackSpy = spyOn(syncTracker, 'trackSyncEvent')

    try {
      const booting = database.connectAfterBindingCredentials()
      await database.reconnect('manual')
      expect(disconnect).not.toHaveBeenCalled()
      expect(trackSpy.mock.calls.map(([eventName]) => eventName)).not.toContain('sync_reconnect_error')

      binding.resolve()
      await booting
    } finally {
      trackSpy.mockRestore()
    }
    expect(powerSync.connect).toHaveBeenCalledTimes(1)
  })

  it('does not hold close() behind a pending credential binding', async () => {
    const { database, powerSync, binding } = makeBindingDatabase()
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)

    const booting = database.connectAfterBindingCredentials()
    await database.connectToSync()
    await database.close()
    expect(powerSync.close).toHaveBeenCalledTimes(1)

    binding.resolve()
    await booting
    // The boot connect found the instance already closed.
    expect(powerSync.connect).not.toHaveBeenCalled()
  })

  it('refuses the connect, without rejecting, when the key store cannot be read', async () => {
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    const read = spyOn(cryptoModule, 'getAK').mockRejectedValue(new Error('storage blocked'))

    try {
      await expect(database.connectAfterBindingCredentials()).resolves.toBeUndefined()
    } finally {
      read.mockRestore()
    }

    expect(powerSync.connect).not.toHaveBeenCalled()
  })

  it('does not open the stream when sync is turned off while the key store is being read', async () => {
    const powerSync = {
      registerListener: () => () => {},
      connect: mock(async () => {}),
      disconnect: mock(async () => {}),
    }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    const keyRead = Promise.withResolvers<{ unused: true } | null>()
    const read = spyOn(cryptoModule, 'getAK').mockImplementation(() => keyRead.promise as never)

    try {
      const connecting = database.connectToSync()
      for (let turn = 0; turn < 100 && read.mock.calls.length === 0; turn++) {
        await Promise.resolve()
      }
      // The connect is parked on the key read; without this the test would prove nothing.
      expect(read).toHaveBeenCalled()

      // What `setSyncEnabled(false)` does first, while the connect is parked on the key read.
      useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
      keyRead.resolve({ unused: true })
      await connecting
    } finally {
      read.mockRestore()
    }

    expect(powerSync.connect).not.toHaveBeenCalled()
  })

  it('does not open the stream when the backend rejects the version while the key store is being read', async () => {
    const powerSync = {
      registerListener: () => () => {},
      connect: mock(async () => {}),
      disconnect: mock(async () => {}),
    }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    const keyRead = Promise.withResolvers<{ unused: true } | null>()
    const read = spyOn(cryptoModule, 'getAK').mockImplementation(() => keyRead.promise as never)

    try {
      const connecting = database.connectToSync()
      for (let turn = 0; turn < 100 && read.mock.calls.length === 0; turn++) {
        await Promise.resolve()
      }
      // The connect is parked on the key read; without this the test would prove nothing.
      expect(read).toHaveBeenCalled()

      // A 426 lands while the connect waits: the disconnect it triggers no-ops, as nothing is connected yet.
      handleAppVersionUnsupported(426)
      keyRead.resolve({ unused: true })
      await connecting
    } finally {
      read.mockRestore()
      resetAppVersionBlockedForTesting()
    }

    expect(powerSync.connect).not.toHaveBeenCalled()
  })

  it('connects a tab that was keyless at boot once another tab announces stored keys', async () => {
    await clearAllKeys()
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    database['startKeyringListener']()

    try {
      await database.connectAfterBindingCredentials()
      expect(powerSync.connect).not.toHaveBeenCalled()

      await provisionKeyring()
      dbEncryption.postKeysSyncMessage({ type: 'invalidate' })
      for (let waited = 0; powerSync.connect.mock.calls.length === 0 && waited < 2_000; waited += 10) {
        await Bun.sleep(10)
      }
    } finally {
      database['stopKeyringListener']()
    }

    expect(powerSync.connect).toHaveBeenCalledTimes(1)
  })

  describe('a tab that was keyless at boot and missed the announcement', () => {
    const setVisibility = (state: 'visible' | 'hidden') =>
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })

    const bootKeyless = async () => {
      await clearAllKeys()
      const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
      const database = new PowerSyncDatabaseImpl()
      Object.assign(database, { powerSync, _db: getDb() })
      useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
      database['startKeyringListener']()
      await database.connectAfterBindingCredentials()
      expect(powerSync.connect).not.toHaveBeenCalled()
      return { database, powerSync }
    }

    const nextTab = async (powerSync: { connect: { mock: { calls: unknown[] } } }) => {
      document.dispatchEvent(new Event('visibilitychange'))
      for (let waited = 0; powerSync.connect.mock.calls.length === 0 && waited < 500; waited += 10) {
        await Bun.sleep(10)
      }
    }

    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState')
    })

    it('connects once the tab becomes visible, with no announcement', async () => {
      const { database, powerSync } = await bootKeyless()

      try {
        await provisionKeyring()
        setVisibility('visible')
        await nextTab(powerSync)
      } finally {
        database['stopKeyringListener']()
      }

      expect(powerSync.connect).toHaveBeenCalledTimes(1)
    })

    it('does not look again while the tab is hidden', async () => {
      const { database, powerSync } = await bootKeyless()

      try {
        await provisionKeyring()
        setVisibility('hidden')
        await nextTab(powerSync)
      } finally {
        database['stopKeyringListener']()
      }

      expect(powerSync.connect).not.toHaveBeenCalled()
    })

    it('stops listening once the keyring listener is stopped', async () => {
      const { database, powerSync } = await bootKeyless()
      database['stopKeyringListener']()

      await provisionKeyring()
      setVisibility('visible')
      await nextTab(powerSync)

      expect(powerSync.connect).not.toHaveBeenCalled()
    })
  })

  // The keyring check refuses a keyless device as well, so only a full keyring proves the
  // version gate refuses on its own, whatever order the two checks run in.
  it('refuses to connect a version-blocked build even when the device holds its keyring', async () => {
    const powerSync = { registerListener: () => () => {}, connect: mock(async () => {}) }
    const database = new PowerSyncDatabaseImpl()
    Object.assign(database, { powerSync, _db: getDb() })
    await provisionKeyring()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
    handleAppVersionUnsupported(426)

    try {
      await database.connectAfterBindingCredentials()
    } finally {
      resetAppVersionBlockedForTesting()
    }

    expect(powerSync.connect).not.toHaveBeenCalled()
  })
})
