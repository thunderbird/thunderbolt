/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The encrypted-row guard. It runs the real Node SDK and the real shared middleware against a fake sync service, and
 * pins what a PowerSync upgrade could break without a type error: the `bucketStorageAdapter` cast, the
 * `control(PROCESS_BSON_LINE)` contract, and the plaintext quarantine. See "Node SDK upgrade note" in
 * `docs/internals/architecture/powersync-sync-middleware.md`.
 */

import type { PowerSyncDatabase } from '@powersync/node'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { BSON } from 'bson'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toUserUIMessage } from '../../../shared/agent-core/turn-to-ui-message.ts'
import { encryptedColumnsMap } from '../../../shared/e2ee-types.ts'
import { generateAK, mintDEK } from '../../../shared/sync/crypto/primitives.ts'
import { saveMessagesWithContextUpdate } from '../../../shared/sync/dal/chat-messages.ts'
import { createChatThread } from '../../../shared/sync/dal/chat-threads.ts'
import { openLocalDatabase, type LocalDatabase } from '../db/open.ts'
import { sharedTestHome } from '../db/test-home.ts'
import { tryAcquireSecureFileLock } from '../lib/secure-fs.ts'
import type { AccountFetch } from '../provider-runtime/types.ts'
import { createSyncCodec, type SyncCodec } from './codec.ts'
import { createSyncConnector } from './connector.ts'
import { createDeviceKeys } from './device-keys.ts'
import { createSyncEngine, installDecryption } from './engine.ts'

const vendoredSqlite = join(import.meta.dir, '../../vendor/libsqlite3.dylib')
const missingVendoredSqlite = process.platform === 'darwin' && !existsSync(vendoredSqlite)

const testTimeout = 15_000
const plaintext = 'the secret plaintext'

type UploadOperation = { op: string; type: string; id: string; data?: Record<string, unknown> }

/** Polls until `check` holds, so a test fails with its own assertion rather than a bare timeout. */
const waitUntil = async (check: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

type FakeBackend = {
  readonly url: string
  readonly uploads: UploadOperation[]
  readonly stop: () => void
}

/**
 * The slice of the backend the CLI talks to: the token route, the upload route (recorded), and a PowerSync stream
 * that sends `lines` as a BSON stream and then stays open, as the real service does.
 */
const startFakeBackend = (lines: readonly object[]): FakeBackend => {
  const uploads: UploadOperation[] = []
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === '/v1/powersync/token') {
        return Response.json({
          token: 'powersync.jwt',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          powerSyncUrl: new URL(request.url).origin,
        })
      }
      if (pathname === '/sync/stream') {
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => {
            for (const line of lines) controller.enqueue(BSON.serialize(line))
          },
        })
        return new Response(body, { headers: { 'content-type': 'application/vnd.powersync.bson-stream' } })
      }
      if (pathname === '/v1/powersync/upload' && request.method === 'PUT') {
        const { operations } = (await request.json()) as { operations: UploadOperation[] }
        uploads.push(...operations)
        return Response.json({ success: true })
      }
      return new Response(null, { status: 404 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, uploads, stop: () => void server.stop(true) }
}

/** The stream for one bucket holding `entries`, with checksums of zero so the checkpoint adds up. */
const streamOf = (entries: readonly { table: string; id: string; row: Record<string, unknown> }[]): object[] => [
  {
    checkpoint: {
      last_op_id: String(entries.length),
      write_checkpoint: null,
      buckets: [{ bucket: 'account', checksum: 0, priority: 3, count: entries.length }],
    },
  },
  ...(entries.length === 0
    ? []
    : [
        {
          data: {
            bucket: 'account',
            has_more: false,
            after: '0',
            next_after: String(entries.length),
            data: entries.map((entry, index) => ({
              op_id: String(index + 1),
              op: 'PUT',
              object_type: entry.table,
              object_id: entry.id,
              checksum: 0,
              data: JSON.stringify(entry.row),
            })),
          },
        },
      ]),
  { checkpoint_complete: { last_op_id: String(entries.length) } },
]

type Fixture = {
  readonly local: LocalDatabase
  readonly syncCodec: SyncCodec
  readonly hasStagedAK: () => Promise<boolean>
  readonly connect: (backend: FakeBackend, options?: { hook: boolean }) => Promise<void>
}

let tempDir = ''
let fixture: Fixture | null = null

afterAll(async () => {
  await rm(sharedTestHome, { recursive: true, force: true })
})

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'thunderbolt-sync-guard-'))
})

afterEach(async () => {
  const current = fixture
  fixture = null
  if (current) {
    await current.local.powerSync.disconnect()
    await current.local.close()
    await rm(join(sharedTestHome, 'db'), { recursive: true, force: true })
  }
  await rm(tempDir, { recursive: true, force: true })
})

/** Real keys in a temp key file, a real database, and a connector pointed at whichever fake backend `connect` gets. */
const openFixture = async (): Promise<Fixture> => {
  const keys = createDeviceKeys(join(tempDir, 'keys.json')).keys
  const ak = await generateAK(true)
  const { wrappedKey } = await mintDEK(ak, '0')
  await keys.storeAK(ak, { keyVersion: 1, primaryKeyId: '0' })
  await keys.storeDEK('0', wrappedKey)
  const syncCodec = createSyncCodec({
    getAK: keys.getAK,
    getDEK: keys.getDEK,
    getPrimaryKeyId: keys.getPrimaryKeyId,
  })
  const local = await openLocalDatabase({ home: sharedTestHome })
  const connect: Fixture['connect'] = async (backend, { hook } = { hook: true }) => {
    if (hook) installDecryption(local.powerSync, syncCodec.codec, syncCodec.hasStagedAK)
    const connector = createSyncConnector({
      session: { backendUrl: `${backend.url}/v1`, bearer: 'signed.jwt', deviceId: 'cli-guard' },
      deviceName: 'Thunderbolt CLI',
      fetchFn: fetch as AccountFetch,
      codec: syncCodec.codec,
      hasStagedAK: syncCodec.hasStagedAK,
      getPrimaryKeyId: keys.getPrimaryKeyId,
      stageKeyring: async () => {},
      onRevoked: async () => {},
      onPaused: () => {},
    })
    await local.powerSync.connect(connector)
  }
  fixture = { local, syncCodec, hasStagedAK: syncCodec.hasStagedAK, connect }
  return fixture
}

/** The raw JSON blobs PowerSync stores for a table, which the SQL views read through. */
const storedBlobs = async (powerSync: PowerSyncDatabase, table: string): Promise<string[]> =>
  (await powerSync.getAll<{ data: string }>(`SELECT data FROM ps_data__${table}`)).map((row) => row.data)

const hasSynced = (powerSync: PowerSyncDatabase) => () => powerSync.currentStatus.hasSynced === true

const messageContext = { table: 'chat_messages', column: 'content', rowId: 'm1' }

describe.skipIf(missingVendoredSqlite)('the CLI sync guard', () => {
  it(
    'stores the plaintext of an encrypted column, never ciphertext',
    async () => {
      const { local, syncCodec, connect } = await openFixture()
      const content = await syncCodec.codec.encode(plaintext, messageContext)
      const backend = startFakeBackend(
        streamOf([{ table: 'chat_messages', id: 'm1', row: { chat_thread_id: 't1', role: 'user', content } }]),
      )
      try {
        await connect(backend)
        await waitUntil(hasSynced(local.powerSync), 'the first sync')

        const rows = await local.powerSync.getAll<{ content: string }>('SELECT content FROM chat_messages')
        expect(rows).toEqual([{ content: plaintext }])
        const blobs = await storedBlobs(local.powerSync, 'chat_messages')
        expect(blobs).toHaveLength(1)
        expect(blobs.join('')).toContain(plaintext)
        expect(blobs.join('')).not.toContain('__enc:')
      } finally {
        backend.stop()
      }
    },
    testTimeout,
  )

  it(
    'would store ciphertext without the hook, so the check above guards something',
    async () => {
      const { local, syncCodec, connect } = await openFixture()
      const content = await syncCodec.codec.encode(plaintext, messageContext)
      const backend = startFakeBackend(
        streamOf([{ table: 'chat_messages', id: 'm1', row: { chat_thread_id: 't1', role: 'user', content } }]),
      )
      try {
        await connect(backend, { hook: false })
        await waitUntil(hasSynced(local.powerSync), 'the first sync')

        const blobs = await storedBlobs(local.powerSync, 'chat_messages')
        expect(blobs.join('')).toContain('__enc:')
      } finally {
        backend.stop()
      }
    },
    testTimeout,
  )

  it(
    'quarantines plaintext in a mapped column and leaves the row absent',
    async () => {
      const { local, connect } = await openFixture()
      const backend = startFakeBackend(
        streamOf([
          { table: 'chat_messages', id: 'm1', row: { chat_thread_id: 't1', role: 'user', content: plaintext } },
        ]),
      )
      try {
        await connect(backend)
        await waitUntil(hasSynced(local.powerSync), 'the first sync')

        expect(await local.powerSync.getAll('SELECT id FROM chat_messages')).toEqual([])
        expect(await storedBlobs(local.powerSync, 'chat_messages')).toEqual([])
      } finally {
        backend.stop()
      }
    },
    testTimeout,
  )

  it(
    'uploads a message written through the chat DAL with every mapped column encrypted',
    async () => {
      const { local, connect } = await openFixture()
      const backend = startFakeBackend(streamOf([]))
      try {
        await createChatThread(local.db, {
          id: 't1',
          title: plaintext,
          cwd: '/secret/project',
          agentId: null,
          isEncrypted: 0,
          contextSize: null,
          triggeredBy: null,
          wasTriggeredByAutomation: 0,
        })
        await saveMessagesWithContextUpdate(local.db, 't1', [toUserUIMessage('m1', plaintext)])

        await connect(backend)
        await waitUntil(
          () => ['chat_threads', 'chat_messages'].every((table) => backend.uploads.some((op) => op.type === table)),
          'both uploads',
        )

        const mapped = backend.uploads.flatMap((operation) =>
          (encryptedColumnsMap[operation.type] ?? []).flatMap((column) => {
            const value = operation.data?.[column]
            return value === undefined || value === null ? [] : [{ operation, column, value }]
          }),
        )
        const columns = mapped.map(({ operation, column }) => `${operation.type}.${column}`)
        expect(columns).toContain('chat_threads.title')
        expect(columns).toContain('chat_threads.cwd')
        expect(columns).toContain('chat_messages.content')
        expect(columns).toContain('chat_messages.parts')
        for (const { value } of mapped) {
          expect(typeof value === 'string' && value.startsWith('__enc:')).toBe(true)
        }
        expect(JSON.stringify(backend.uploads)).not.toContain(plaintext)
        expect(JSON.stringify(backend.uploads)).not.toContain('/secret/project')
      } finally {
        backend.stop()
      }
    },
    testTimeout,
  )
})

describe('createSyncEngine', () => {
  const unusedPowerSync = {} as PowerSyncDatabase
  const idle = () => {
    throw new Error('not reached')
  }
  const engineWith = (lockPath: string, hasStagedAK: () => Promise<boolean>) =>
    createSyncEngine({
      powerSync: unusedPowerSync,
      deviceId: 'cli-guard',
      lockPath,
      connector: { fetchCredentials: async () => null, uploadData: async () => {} },
      hasStagedAK,
      startResponder: idle,
      onRevoked: async () => {},
      warn: () => {},
    })

  it('stays local without an account key and frees the lock', async () => {
    const lockPath = join(tempDir, 'sync.lock')

    expect(await engineWith(lockPath, async () => false).start()).toBe('no-keys')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('stays local while another session holds the lock', async () => {
    const lockPath = join(tempDir, 'sync.lock')
    const release = await tryAcquireSecureFileLock(lockPath)
    try {
      const engine = engineWith(lockPath, async () => true)

      expect(await engine.start()).toBe('locked')
    } finally {
      await release?.()
    }
  })

  describe('with a fake database', () => {
    type WatchHandler = { onResult: (result: { rows?: { _array: unknown[] } }) => void; onError: (e: Error) => void }

    const setup = (
      overrides: {
        hasStagedAK?: () => Promise<boolean>
        ready?: Promise<void>
        connect?: () => Promise<void>
        disconnect?: () => Promise<void>
      } = {},
    ) => {
      const lockPath = join(tempDir, 'sync.lock')
      const calls: string[] = []
      const watchers: WatchHandler[] = []
      const warnings: string[] = []
      let revoked = 0
      const status = { connected: false, connecting: false, lastSyncedAt: undefined as Date | undefined }
      const powerSync = {
        currentStatus: status,
        connect: async () => {
          calls.push('connect')
          await overrides.connect?.()
        },
        disconnect: async () => {
          calls.push('disconnect')
          await overrides.disconnect?.()
        },
        watch: (_sql: string, _params: unknown[], handler: WatchHandler) => {
          calls.push('watch')
          watchers.push(handler)
        },
        getUploadQueueStats: async () => ({ count: 3 }),
      } as unknown as PowerSyncDatabase
      const engine = createSyncEngine({
        powerSync,
        deviceId: 'cli-guard',
        lockPath,
        connector: { fetchCredentials: async () => null, uploadData: async () => {} },
        hasStagedAK: overrides.hasStagedAK ?? (async () => true),
        startResponder: () => ({
          ready: overrides.ready ?? Promise.resolve(),
          stop: () => calls.push('responder.stop'),
          trackedKeyIdCount: () => 0,
        }),
        onRevoked: async () => {
          revoked += 1
        },
        warn: (message) => warnings.push(message),
      })
      return { engine, lockPath, calls, watchers, warnings, status, revoked: () => revoked }
    }

    it('starts, shares a start in flight, and reports already-running after', async () => {
      const { engine, calls, lockPath } = setup()

      const [first, second] = await Promise.all([engine.start(), engine.start()])

      expect(first).toBe('started')
      expect(second).toBe('started')
      expect(calls.filter((call) => call === 'connect')).toHaveLength(1)
      expect(await engine.start()).toBe('already-running')
      expect(existsSync(lockPath)).toBe(true)
      await engine.stop()
    })

    it('stops in order and frees the lock', async () => {
      const { engine, calls, lockPath } = setup()
      await engine.start()

      await engine.stop()

      expect(calls.slice(-2)).toEqual(['responder.stop', 'disconnect'])
      expect(existsSync(lockPath)).toBe(false)
      await engine.stop()
      expect(calls.filter((call) => call === 'disconnect')).toHaveLength(1)
    })

    it('keeps a second stop and a restart waiting while the first teardown still holds the lock', async () => {
      const gate = Promise.withResolvers<void>()
      const { engine, lockPath } = setup({ disconnect: () => gate.promise })
      await engine.start()

      const first = engine.stop()
      let secondDone = false
      const second = engine.stop().then(() => {
        secondDone = true
      })
      await Bun.sleep(10)
      const restart = engine.start()
      await Bun.sleep(10)
      expect(secondDone).toBe(false)
      expect(existsSync(lockPath)).toBe(true)

      gate.resolve()
      await Promise.all([first, second])

      expect(await restart).toBe('started')
      await engine.stop()
      expect(existsSync(lockPath)).toBe(false)
    })

    it('lets a stop during the key check win', async () => {
      const gate = Promise.withResolvers<boolean>()
      const { engine, calls, lockPath } = setup({ hasStagedAK: () => gate.promise })
      const started = engine.start()
      await new Promise((resolve) => setTimeout(resolve, 20))

      const stopped = engine.stop()
      gate.resolve(true)

      expect(await started).toBe('cancelled')
      await stopped
      expect(calls).not.toContain('connect')
      expect(existsSync(lockPath)).toBe(false)
    })

    it('lets a stop while the responder is staging win', async () => {
      const gate = Promise.withResolvers<void>()
      const { engine, calls, lockPath } = setup({ ready: gate.promise })
      const started = engine.start()
      await new Promise((resolve) => setTimeout(resolve, 20))

      const stopped = engine.stop()
      gate.resolve()

      expect(await started).toBe('cancelled')
      await stopped
      expect(calls).not.toContain('connect')
      expect(calls).not.toContain('watch')
      expect(calls).toContain('disconnect')
      expect(existsSync(lockPath)).toBe(false)
    })

    it('frees the lock when the key check throws before the engine runs', async () => {
      const { engine, lockPath } = setup({
        hasStagedAK: async () => {
          throw new Error('corrupt key file')
        },
      })

      await expect(engine.start()).rejects.toThrow('corrupt key file')

      expect(existsSync(lockPath)).toBe(false)
    })

    it('tears down and rethrows when connecting fails', async () => {
      const { engine, lockPath } = setup({
        connect: async () => {
          throw new Error('no network stack')
        },
      })

      await expect(engine.start()).rejects.toThrow('no network stack')

      expect(existsSync(lockPath)).toBe(false)
      expect(await engine.start().catch(() => 'failed again')).toBe('failed again')
    })

    it('frees the lock even when disconnecting throws', async () => {
      const failing = createSyncEngine({
        powerSync: {
          currentStatus: {},
          connect: async () => {},
          disconnect: async () => {
            throw new Error('disconnect failed')
          },
          watch: () => {},
        } as unknown as PowerSyncDatabase,
        deviceId: 'cli-guard',
        lockPath: join(tempDir, 'other.lock'),
        connector: { fetchCredentials: async () => null, uploadData: async () => {} },
        hasStagedAK: async () => true,
        startResponder: () => ({ ready: Promise.resolve(), stop: () => {}, trackedKeyIdCount: () => 0 }),
        onRevoked: async () => {},
        warn: () => {},
      })
      await failing.start()

      await expect(failing.stop()).rejects.toThrow('disconnect failed')

      expect(existsSync(join(tempDir, 'other.lock'))).toBe(false)
    })

    it('maps the connection to a status', async () => {
      const { engine, status } = setup()
      expect((await engine.status()).state).toBe('stopped')
      await engine.start()

      expect(await engine.status()).toMatchObject({ state: 'offline', pendingUploads: 3, lockedByOtherSession: false })
      status.connecting = true
      expect((await engine.status()).state).toBe('connecting')
      status.connected = true
      expect((await engine.status()).state).toBe('connected')
      await engine.stop()
    })

    it('runs the revoked reset when the devices row says revoked, and ignores a live one', async () => {
      const { engine, watchers, revoked } = setup()
      await engine.start()

      watchers[0]?.onResult({ rows: { _array: [{ revoked_at: null }] } })
      expect(revoked()).toBe(0)
      watchers[0]?.onResult({ rows: { _array: [{ revoked_at: '2026-12-01T00:00:00Z' }] } })
      expect(revoked()).toBe(1)
      await engine.stop()
    })

    it('reports a watch error instead of dropping it', async () => {
      const { engine, watchers, warnings } = setup()
      await engine.start()

      watchers[0]?.onError(new Error('watch broke'))

      expect(warnings.join('')).toContain('watch broke')
      await engine.stop()
    })
  })
})
