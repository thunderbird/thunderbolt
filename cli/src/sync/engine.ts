/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { toError } from '@earendil-works/pi-agent-core'
import type { PowerSyncBackendConnector, PowerSyncDatabase } from '@powersync/node'
import type { EncryptionCodec } from '../../../shared/e2ee-types.ts'
import { createEncryptionMiddleware, type MiddlewareLog } from '../../../shared/sync/encryption-middleware.ts'
import type { KeyRequestResponder } from '../../../shared/sync/keys/key-request-responder.ts'
import { installSyncTransformers } from '../../../shared/sync/sync-transform.ts'
import { tryAcquireSecureFileLock } from '../lib/secure-fs.ts'

/**
 * Routes every downloaded sync line through the shared decryption middleware, before PowerSync writes it.
 * Run it once on a freshly opened database and before the first `connect()`.
 *
 * PowerSync has no public hook for this, so it reaches the protected `bucketStorageAdapter` field. Without the
 * hook, ciphertext would be stored as the row value. `engine.test.ts` pins this cast and the line contract.
 */
export const installDecryption = (
  powerSync: PowerSyncDatabase,
  codec: EncryptionCodec,
  hasStagedAK: () => Promise<boolean>,
  log?: MiddlewareLog,
): void => {
  const { bucketStorageAdapter } = powerSync as PowerSyncDatabase & {
    bucketStorageAdapter: Parameters<typeof installSyncTransformers>[0]
  }
  installSyncTransformers(bucketStorageAdapter, [createEncryptionMiddleware(codec, hasStagedAK, log)])
}

export type SyncState = 'stopped' | 'connecting' | 'connected' | 'offline'

export type SyncStatus = {
  readonly state: SyncState
  /** True when another CLI process holds the sync lock, so this session stays local. */
  readonly lockedByOtherSession: boolean
  readonly lastSyncedAt: Date | null
  readonly pendingUploads: number
}

/** What `start()` did. */
export type StartOutcome = 'started' | 'already-running' | 'locked' | 'no-keys' | 'cancelled'

export type SyncEngineDeps = {
  readonly powerSync: PowerSyncDatabase
  readonly deviceId: string
  /** The PID lock file that keeps one process syncing per database. */
  readonly lockPath: string
  readonly connector: PowerSyncBackendConnector
  readonly hasStagedAK: () => Promise<boolean>
  /** Starts the key-request responder; it stages the keyring itself and settles `ready` once done. */
  readonly startResponder: () => KeyRequestResponder
  /** The `devices` row for this CLI says it was revoked: wipe and leave. */
  readonly onRevoked: () => Promise<void>
  /** Reports a failure the engine cannot throw to anyone. */
  readonly warn: (message: string) => void
}

export type SyncEngine = {
  readonly start: () => Promise<StartOutcome>
  readonly stop: () => Promise<void>
  readonly status: () => Promise<SyncStatus>
}

type Running = {
  readonly release: () => Promise<void>
  readonly responder: KeyRequestResponder
  readonly stopWatching: AbortController
}

/**
 * The session-scoped sync engine over the database the session already opened. One process syncs at a time (the
 * Node SDK has no cross-process sync lock); another session stays local and its writes upload from the syncing one.
 */
export const createSyncEngine = (deps: SyncEngineDeps): SyncEngine => {
  const { powerSync } = deps
  let running: Running | null = null
  let blockedByLock = false
  let starting: Promise<StartOutcome> | null = null
  /** Bumped by every `stop()`; a start that began under an older value gives up. */
  let generation = 0

  /** Revoking a device drops its account streams but not its own `devices` row, which arrives with `revoked_at` set. */
  const watchOwnRevocation = (signal: AbortSignal): void => {
    powerSync.watch(
      'SELECT revoked_at FROM devices WHERE id = ?',
      [deps.deviceId],
      {
        onResult: (result) => {
          if (result.rows?._array.some((row: { revoked_at: string | null }) => row.revoked_at !== null)) {
            deps
              .onRevoked()
              .catch((error) => deps.warn(`Could not remove the revoked device's data: ${toError(error).message}\n`))
          }
        },
        onError: (error) => deps.warn(`Sync could not watch this CLI's device status: ${toError(error).message}\n`),
      },
      { signal },
    )
  }

  /** The teardown in flight, so a second `stop()` or a `start()` waits for the lock to be released. */
  let tearingDown: Promise<void> | null = null

  const teardown = (): Promise<void> => {
    if (tearingDown !== null) return tearingDown
    if (running === null) return Promise.resolve()
    const { release, responder, stopWatching } = running
    running = null
    stopWatching.abort()
    responder.stop()
    tearingDown = (async () => {
      try {
        await powerSync.disconnect()
      } finally {
        await release()
      }
    })().finally(() => {
      tearingDown = null
    })
    return tearingDown
  }

  /** Frees the lock when a step before `running` is set throws, since `teardown` has nothing to release yet. */
  const releaseOnThrow = async <T>(release: () => Promise<void>, work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      await release()
      throw error
    }
  }

  /** Runs the start; a `stop()` during any wait makes it return `cancelled`, leaving what it set up to `stop()`. */
  const run = async (): Promise<StartOutcome> => {
    const startedAt = generation
    const cancelled = () => generation !== startedAt
    await tearingDown?.catch(() => {})
    const release = await tryAcquireSecureFileLock(deps.lockPath)
    blockedByLock = release === null
    if (release === null) return 'locked'
    if (cancelled()) {
      await release()
      return 'cancelled'
    }
    const hasKeys = await releaseOnThrow(release, deps.hasStagedAK)
    if (!hasKeys || cancelled()) {
      await release()
      return hasKeys ? 'cancelled' : 'no-keys'
    }
    const responder = await releaseOnThrow(release, async () => deps.startResponder())
    const stopWatching = new AbortController()
    running = { release, responder, stopWatching }
    await responder.ready
    if (cancelled()) return 'cancelled'
    watchOwnRevocation(stopWatching.signal)
    await powerSync.connect(deps.connector)
    return cancelled() ? 'cancelled' : 'started'
  }

  /** Single-flight: a second call while one is in flight shares it. */
  const start = (): Promise<StartOutcome> => {
    if (running !== null && starting === null) return Promise.resolve('already-running')
    starting ??= run()
      .catch(async (error) => {
        await teardown()
        throw error
      })
      .finally(() => {
        starting = null
      })
    return starting
  }

  /**
   * Waits for an in-flight start rather than cancelling its waits: the responder's keyring staging cannot be
   * aborted, so tearing down early would leave it writing keys after `stop()` returned. A stalled connection can
   * therefore delay a stop by the staging's own request timeouts.
   */
  const stop = async (): Promise<void> => {
    generation += 1
    await starting?.catch(() => {})
    await teardown()
  }

  const status = async (): Promise<SyncStatus> => {
    const { connected, connecting, lastSyncedAt } = powerSync.currentStatus
    const state = (): SyncState => {
      if (running === null) return 'stopped'
      if (connected) return 'connected'
      return connecting ? 'connecting' : 'offline'
    }
    return {
      state: state(),
      lockedByOtherSession: blockedByLock && running === null,
      lastSyncedAt: lastSyncedAt ?? null,
      pendingUploads: (await powerSync.getUploadQueueStats()).count,
    }
  }

  return { start, stop, status }
}
