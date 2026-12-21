/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { authBaseUrl, backendHeaders } from '../auth/config.ts'
import { compareAndSetAuthConfig, loadAuthConfig } from '../auth/token-store.ts'
import { isRecord } from '../lib/json.ts'
import type { AccountFetch, CliAuth } from '../provider-runtime/types.ts'
import { createDeviceKeys } from './device-keys.ts'

const probeTimeoutMs = 10_000

/** What the user sees after a revoked CLI wiped itself. */
export const revokedMessage =
  'This CLI was removed from your Thunderbolt account. Its keys and sign-in were deleted. Run /login to sign in again.'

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

/**
 * Deletes everything a revoked CLI holds: its encryption keys and its sign-in. Does nothing when the stored
 * sign-in already belongs to another device id, so a stale process cannot erase a newer login.
 */
export const forgetRevokedDevice = async (revokedDeviceId: string): Promise<void> => {
  const auth = await loadAuthConfig()
  if (auth !== null && auth.deviceId !== revokedDeviceId) return
  // The wipe runs only while the sign-in is still the one read above, so a newer login keeps its keys.
  await compareAndSetAuthConfig({ kind: 'exact', auth }, null, undefined, createDeviceKeys().forgetDeviceKeys)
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
