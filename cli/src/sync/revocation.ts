/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { rm } from 'node:fs/promises'
import { authBaseUrl, backendHeaders } from '../auth/config.ts'
import { compareAndSetAuthConfig, loadAuthConfig } from '../auth/token-store.ts'
import { isRecord } from '../lib/json.ts'
import { foreignLockHolderPid } from '../lib/secure-fs.ts'
import { databaseDir, syncLockPath } from '../paths.ts'
import type { AccountFetch, CliAuth } from '../provider-runtime/types.ts'
import { createDeviceKeys } from './device-keys.ts'
import { BackendRequestError } from './encryption-client.ts'
import { removeSyncState } from './sync-state.ts'

const probeTimeoutMs = 10_000

/** What the user sees after a revoked CLI wiped itself. */
export const revokedMessage =
  'This CLI was removed from your Thunderbolt account. Its keys, sign-in and synced data were deleted. Run /login to sign in again.'

/** What the interactive session lends to the revoked-device reset: it holds the database and the sync engine. */
export type LiveSession = {
  /** Stops syncing, leaving the database open. */
  readonly stopSync: () => Promise<void>
  /** Stops syncing and closes the database, so its files can be deleted. */
  readonly release: () => Promise<void>
  /** Ends the session. */
  readonly leave: () => void
}

let liveSession: LiveSession | null = null

/** Registers (or, with null, clears) the interactive session that the revoked-device reset and `/logout` act on. */
export const setLiveSession = (session: LiveSession | null): void => {
  liveSession = session
}

/** Whether an interactive session is registered, and so ends itself after a revoked-device reset. */
export const hasLiveSession = (): boolean => liveSession !== null

/** Stops syncing in the interactive session, if any. `/logout` calls it before the server revokes the device. */
export const stopLiveSync = async (): Promise<void> => {
  await liveSession?.stopSync()
}

/**
 * The refusal to print when another live Thunderbolt process on this computer holds the sync lock, or null.
 * Only that process can stop its own sync, so turning sync off or logging out here would leave it syncing
 * (or let it see the device revoked first and wipe the data).
 */
export const otherSyncSessionRefusal = async (action: string): Promise<string | null> => {
  const pid = await foreignLockHolderPid(syncLockPath())
  if (pid === null) return null
  return `Another Thunderbolt session on this computer (pid ${pid}) is syncing. Quit it first, then run ${action} again.`
}

/** Matches the backend answers for a revoked device: the `DEVICE_DISCONNECTED` 403, or a 410 Gone. */
export const isRevokedRefusal = (error: unknown): boolean =>
  error instanceof BackendRequestError &&
  ((error.status === 403 && error.code === 'DEVICE_DISCONNECTED') || error.status === 410)

/**
 * The app's revocation probe. Revoking a device deletes its sessions, so a revoked CLI sees a plain 401,
 * while the session check answers 403 `DEVICE_DISCONNECTED` for a revoked device id even without a live
 * session. A failed probe says nothing, so it reads as not revoked.
 */
export const isDeviceRevoked = async (
  backendUrl: string,
  deviceId: string,
  fetchFn: AccountFetch = fetch as AccountFetch,
): Promise<boolean> => {
  try {
    const response = await fetchFn(`${authBaseUrl(backendUrl)}/get-session`, {
      headers: backendHeaders({ 'X-Device-ID': deviceId }),
      redirect: 'error',
      signal: AbortSignal.timeout(probeTimeoutMs),
    })
    if (response.status !== 403) return false
    const body = (await response.json()) as unknown
    return isRecord(body) && body.code === 'DEVICE_DISCONNECTED'
  } catch {
    return false
  }
}

let resetting: Promise<void> | null = null

const resetRevokedDevice = async (revokedDeviceId: string): Promise<void> => {
  const auth = await loadAuthConfig()
  if (auth === null || auth.deviceId !== revokedDeviceId) return
  await liveSession?.stopSync()
  // The wipe runs only while the sign-in is still the one read above, so a newer login keeps its keys.
  const wiped = await compareAndSetAuthConfig(
    { kind: 'exact', auth },
    null,
    undefined,
    createDeviceKeys().forgetDeviceKeys,
  )
  if (!wiped) return
  try {
    await liveSession?.release()
    await rm(databaseDir(), { recursive: true, force: true })
  } finally {
    await removeSyncState()
    liveSession?.leave()
  }
}

/**
 * Deletes everything a revoked CLI holds: its encryption keys, its sign-in and the synced data (`db/` and
 * `sync.json`), keeping `config.json`. A live session stops syncing first, closes the database and ends after.
 * Does nothing when nobody is signed in or the stored sign-in belongs to another device id, so a stale process
 * cannot erase a newer login, nor data the user chose to leave on the device at logout. Concurrent triggers
 * (the connector, the `devices` watch, a `/sync` command) share one reset.
 */
export const forgetRevokedDevice = (revokedDeviceId: string): Promise<void> => {
  resetting ??= resetRevokedDevice(revokedDeviceId).finally(() => {
    resetting = null
  })
  return resetting
}

/** Wipes the CLI when the app confirms this device was revoked. True when it did. */
export const forgetDeviceIfRevoked = async (
  auth: Pick<CliAuth, 'backendUrl' | 'deviceId'>,
  fetchFn?: AccountFetch,
): Promise<boolean> => {
  if (!(await isDeviceRevoked(auth.backendUrl, auth.deviceId, fetchFn))) return false
  await forgetRevokedDevice(auth.deviceId)
  return true
}
