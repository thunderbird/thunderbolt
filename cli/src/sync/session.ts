/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PowerSyncDatabase } from '@powersync/node'
import { toError } from '@earendil-works/pi-agent-core'
import { captureKeyStorageLifetime } from '../../../shared/sync/keys/lifetime.ts'
import type { createNewDeviceApproval } from '../../../shared/sync/keys/new-device.ts'
import { createKeyRequestResponder } from '../../../shared/sync/keys/key-request-responder.ts'
import { cliDeviceMetadata, type CliDeviceMetadata } from '../auth/account-client.ts'
import { resolveAccountCredential } from '../auth/token-store.ts'
import { databaseDir } from '../paths.ts'
import type { AccountFetch, ResolvedAccountCredential, SessionCredential } from '../provider-runtime/types.ts'
import { join } from 'node:path'
import { createSyncCodec } from './codec.ts'
import { createSyncConnector } from './connector.ts'
import { createDeviceKeys } from './device-keys.ts'
import { createSyncEngine, installDecryption, type StartOutcome, type SyncEngine, type SyncStatus } from './engine.ts'
import {
  createBackendClient,
  fetchEncryptionMetadata,
  fetchMyEnvelope,
  fetchWrappedKeys,
  registerDevice,
  type BackendClient,
} from './encryption-client.ts'
import { forgetRevokedDevice } from './revocation.ts'
import { loadSyncState } from './sync-state.ts'

/** The cache hooks the key-approval core calls when it adopts or replaces keys. */
export type CodecHooks = {
  readonly dropCachedPrimary: () => void
  readonly invalidateAdoptedKeyring: () => void
  readonly invalidateKeyringCache: () => void
}

export type SyncSessionDeps = {
  readonly powerSync: PowerSyncDatabase
  readonly keys?: ReturnType<typeof createDeviceKeys>
  readonly fetchFn?: AccountFetch
  readonly metadata?: CliDeviceMetadata
  readonly lockPath?: string
  readonly resolveCredential?: () => Promise<ResolvedAccountCredential | null>
  /** Wipes a revoked device; the production one also ends the session. */
  readonly onRevoked?: (deviceId: string) => Promise<void>
  readonly write: (text: string) => void
}

export type CliApproval = ReturnType<typeof createNewDeviceApproval<BackendClient>>

/** The key-approval core for one signed-in session, with the codec hooks it calls when keys change. */
export const createCliApproval = (
  keys: ReturnType<typeof createDeviceKeys>,
  session: SessionCredential,
  userId: string,
  deviceName: string,
  codec: CodecHooks,
): CliApproval =>
  keys.createApproval<BackendClient>({
    api: { registerDevice, fetchMyEnvelope, fetchWrappedKeys, fetchEncryptionMetadata },
    identity: { userId: () => userId, deviceId: () => session.deviceId, deviceName: () => deviceName },
    capture: captureKeyStorageLifetime,
    codec,
    onRefusal: () => {},
  })

/** The one sync engine, codec and key-approval wiring of an interactive session, over its open database. */
export type SyncSession = {
  readonly codecHooks: CodecHooks
  /**
   * Starts syncing as the given signed-in session. It does not check the account owner: `/sync on` does, and
   * `autoStart` relies on logout wiping the keys, so another account finds none and returns `no-keys`.
   */
  readonly start: (session: SessionCredential, userId: string) => Promise<StartOutcome>
  readonly stop: () => Promise<void>
  readonly status: () => Promise<SyncStatus>
  /** Starts syncing when `sync.json` says it is on; stays quiet when it is off or nobody is signed in. */
  readonly autoStart: () => Promise<void>
}

/** Creates the session's sync wiring. It touches nothing until `start`. */
export const createSyncSession = (deps: SyncSessionDeps): SyncSession => {
  const { powerSync, write } = deps
  const keys = deps.keys ?? createDeviceKeys()
  const fetchFn = deps.fetchFn ?? (fetch as AccountFetch)
  const metadata = deps.metadata ?? cliDeviceMetadata
  const lockPath = deps.lockPath ?? join(databaseDir(), 'sync.lock')
  const resolveCredential = deps.resolveCredential ?? (() => resolveAccountCredential())
  const wipeRevoked = deps.onRevoked ?? forgetRevokedDevice
  const syncCodec = createSyncCodec(keys.keys)
  const codecHooks: CodecHooks = {
    dropCachedPrimary: syncCodec.dropCachedPrimary,
    invalidateAdoptedKeyring: syncCodec.invalidateAdoptedKeyring,
    invalidateKeyringCache: syncCodec.invalidateKeyringCache,
  }
  const writeLog = (...args: unknown[]) =>
    write(`${args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ')}\n`)
  let engine: SyncEngine | null = null
  let decryptionInstalled = false
  /** Bumped by `stop()`; a queued start that was asked for under an older value gives up. */
  let generation = 0
  let queue: Promise<unknown> = Promise.resolve()

  // Not awaited by callers inside the sync loop: stopping waits for that loop, so awaiting here would deadlock.
  const resetRevoked = (deviceId: string): void => {
    wipeRevoked(deviceId).catch((error) =>
      write(`Could not remove the revoked device's data: ${toError(error).message}\n`),
    )
  }

  const stopEngine = (): void => {
    engine?.stop().catch((error) => write(`Could not stop sync: ${toError(error).message}\n`))
  }

  const buildEngine = (session: SessionCredential, userId: string): SyncEngine => {
    const http = createBackendClient({ ...session, deviceName: metadata.deviceName }, fetchFn)
    const approval = createCliApproval(keys, session, userId, metadata.deviceName, codecHooks)
    const stageKeyring = () => approval.stageKeyring(http)
    const onRevoked = async (): Promise<void> => resetRevoked(session.deviceId)
    const connector = createSyncConnector({
      session,
      deviceName: metadata.deviceName,
      fetchFn,
      codec: syncCodec.codec,
      hasStagedAK: syncCodec.hasStagedAK,
      getPrimaryKeyId: () => keys.keys.getPrimaryKeyId(),
      stageKeyring,
      onRevoked,
      onPaused: (reason) => {
        write(`Sync paused: ${reason}\n`)
        stopEngine()
      },
    })
    return createSyncEngine({
      powerSync,
      deviceId: session.deviceId,
      lockPath,
      connector,
      hasStagedAK: syncCodec.hasStagedAK,
      startResponder: () =>
        createKeyRequestResponder({
          stageKeyring,
          refreshAK: () => approval.refreshAK(http),
          fetchMetadata: () => fetchEncryptionMetadata(http),
          getKeyVersion: () => keys.keys.getKeyVersion(),
          isReady: syncCodec.hasStagedAK,
          channel: syncCodec.channel,
          log: { warn: writeLog },
        }),
      onRevoked,
      warn: write,
    })
  }

  const start = (session: SessionCredential, userId: string, requestedAt = generation): Promise<StartOutcome> => {
    const result = queue.then(async (): Promise<StartOutcome> => {
      if (requestedAt !== generation) return 'cancelled'
      if (!decryptionInstalled) {
        installDecryption(powerSync, syncCodec.codec, syncCodec.hasStagedAK, { warn: writeLog, error: writeLog })
        decryptionInstalled = true
      }
      await engine?.stop()
      if (requestedAt !== generation) return 'cancelled'
      engine = buildEngine(session, userId)
      return engine.start()
    })
    queue = result.catch(() => {})
    return result
  }

  const stop = async (): Promise<void> => {
    generation += 1
    await engine?.stop()
  }

  const status = async (): Promise<SyncStatus> =>
    engine?.status() ?? {
      state: 'stopped',
      lockedByOtherSession: false,
      lastSyncedAt: powerSync.currentStatus.lastSyncedAt ?? null,
      pendingUploads: (await powerSync.getUploadQueueStats()).count,
    }

  const autoStart = async (): Promise<void> => {
    const requestedAt = generation
    try {
      const settings = await loadSyncState()
      if (settings === null || !settings.enabled) return
      const credential = await resolveCredential()
      if (credential === null || credential.type !== 'session') return
      if ((await start(credential, settings.userId, requestedAt)) === 'no-keys') {
        write('Sync is on, but this CLI has no account key yet. Run /sync on to approve it.\n')
      }
    } catch (error) {
      write(`Sync could not start: ${toError(error).message}. Run /sync on to try again.\n`)
    }
  }

  return { codecHooks, start, stop, status, autoStart }
}
