/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Auth token storage for bearer authentication.
 *
 * Token is stored in localStorage so getAuthToken() is sync (required by Better Auth).
 * device_id is also in localStorage to identify this device (e.g. for PowerSync / devices list).
 *
 * TODO: once we have a proper encryption middleware, we should store the auth token in the settings database.
 */

import { getActiveLocale } from '@/i18n/active-locale'
import { appVersionHeader } from '@/lib/app-version'
import { clearSessionEnded } from '@/lib/session-ended'
import { getDeviceDisplayName } from '@/lib/platform'
import { getLocalSetting, isCurrentServer, markServerAuthenticated } from '@/stores/local-settings-store'
import { setSyncSetupPending } from '@/stores/sync-setup-store'
import { isRecord } from '@shared/lib/is-record'

const deviceIdKey = 'thunderbolt_device_id'
const authTokenKey = 'thunderbolt_auth_token'
const userCacheSecretKey = 'thunderbolt_user_cache_secret'
const authTokenListeners = new Set<() => void>()

/** Subscribes to token changes in this window and other tabs without requiring auth context. */
export const subscribeAuthToken = (listener: () => void): (() => void) => {
  authTokenListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === authTokenKey || event.key === null) {
      listener()
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    authTokenListeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

let authRequestGeneration = 0

/** End pending auth requests before account cleanup starts, including cookie-only sessions. */
export const invalidateAuthRequests = (): void => {
  authRequestGeneration += 1
}

/** Capture the current account lifetime without depending on whether it has a bearer token. */
export const captureAuthRequestLifetime = (): (() => boolean) => {
  const generation = authRequestGeneration
  return () => generation === authRequestGeneration
}

/** Correlate a session payload with its stored bearer; this does not verify the bearer signature. */
export const isCurrentSessionToken = (sessionToken: string | undefined): boolean => {
  const bearer = getAuthToken()
  if (!bearer || !sessionToken) {
    return false
  }
  try {
    // Better Auth's header carries its signed cookie value; session.token is
    // the raw database token before the signature. Cookies may URI-encode it.
    return decodeURIComponent(bearer).split('.')[0] === sessionToken
  } catch {
    return false
  }
}

/** Get or create device_id (from localStorage). */
export const getDeviceId = (): string => {
  let id = localStorage.getItem(deviceIdKey)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(deviceIdKey, id)
  }
  return id
}

/** Read credentials only for this window's selected server; legacy bare tokens belong to its existing selection. */
export const getAuthToken = (): string | null => {
  const cloudUrl = getLocalSetting('cloudUrl')
  if (!isCurrentServer(cloudUrl)) {
    return null
  }
  const raw = localStorage.getItem(authTokenKey)
  if (!raw?.startsWith('{')) {
    return raw
  }
  try {
    const stored: unknown = JSON.parse(raw)
    return isRecord(stored) && stored.cloudUrl === cloudUrl && typeof stored.token === 'string' ? stored.token : null
  } catch {
    return null
  }
}

/** Whether a response still belongs to the bearer session that issued its request. */
export const isCurrentAuthRequest = (headers: Headers, token: string | null = getAuthToken()): boolean =>
  headers.get('Authorization') === (token ? `Bearer ${token}` : null)

/** Store the auth token in localStorage. Use clearAuthToken() to remove. */
export const setAuthToken = (token: string, cloudUrl = getLocalSetting('cloudUrl')): void => {
  if (!isCurrentServer(cloudUrl)) {
    throw new DOMException('The selected server changed', 'AbortError')
  }
  if (token !== getAuthToken()) {
    invalidateAuthRequests()
  }
  if (token) {
    markServerAuthenticated()
    clearSessionEnded()
  }
  // Keep scope and credential in one atomic write so readers cannot combine a
  // new server's token with an old window's configuration.
  localStorage.setItem(authTokenKey, JSON.stringify({ token, cloudUrl }))
  authTokenListeners.forEach((listener) => listener())
}

/** Clear the auth token (for sign-out). */
export const clearAuthToken = (): void => {
  invalidateAuthRequests()
  localStorage.removeItem(authTokenKey)
  setSyncSetupPending(false)
  authTokenListeners.forEach((listener) => listener())
}

/** Clear the device ID (for revoked devices — forces a new ID on next login). */
export const clearDeviceId = (): void => {
  localStorage.removeItem(deviceIdKey)
}

/**
 * Get or create the Tinfoil prompt-cache secret (from localStorage).
 * Per-device, never synced (THU-708). Distinct from the device ID: it must
 * only reach the attested enclave, never our backend.
 *
 * Plain localStorage is deliberate: the same store holds the bearer token,
 * which grants full account access — strictly more than a cache-namespace
 * key. The SDK needs the plaintext string, so a client-side wrapping key
 * would add no protection (it would live in the same origin storage). Moves
 * to encrypted storage together with the auth token (see file TODO).
 */
export const getUserCacheSecret = (): string => {
  const existing = localStorage.getItem(userCacheSecretKey)
  if (existing) {
    return existing
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const secret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  localStorage.setItem(userCacheSecretKey, secret)
  return secret
}

/** Clear the prompt-cache secret (identity teardown — forces a new cache namespace). */
export const clearUserCacheSecret = (): void => {
  localStorage.removeItem(userCacheSecretKey)
}

/**
 * Build authenticated headers (Authorization + device identity + app language).
 * Single source of truth for callers that cannot use the HTTP client (e.g. PowerSync connector).
 * Kept in step with the `beforeRequest` hook in `src/lib/http.ts`, which sets the
 * same headers for callers that can.
 */
export const getAuthenticatedHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = {}
  const token = getAuthToken()
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  const deviceId = getDeviceId()
  if (deviceId) {
    headers['X-Device-ID'] = deviceId
    headers['X-Device-Name'] = getDeviceDisplayName()
  }
  Object.assign(headers, appVersionHeader())
  headers['X-App-Language'] = getActiveLocale()
  return headers
}

/**
 * Subscribe to auth token changes originating in a different browser tab.
 *
 * The `storage` event only fires in tabs OTHER than the one that wrote the value, making
 * it the correct mechanism for cross-tab coordination.
 *
 * @returns Unsubscribe function — call on component unmount.
 */
export const onAuthTokenChangedInOtherTab = (
  listener: (next: string | null, prev: string | null) => void,
): (() => void) => {
  const handler = (event: StorageEvent) => {
    if (event.storageArea !== localStorage || event.key !== authTokenKey) {
      return
    }

    const next = event.newValue
    const prev = event.oldValue

    // Skip same-value writes (no real change), and events a later write has already replaced:
    // acting on a late one would cancel the session that replaced it.
    if (next === prev || next !== localStorage.getItem(authTokenKey)) {
      return
    }

    // If the incoming value is empty/falsy but our own token is still present, the event is
    // legitimate (another tab signed out) — fire the listener once. We do NOT suppress this
    // case; the listener decides how to react.
    listener(next, prev)
  }

  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}
