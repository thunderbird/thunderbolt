/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Session } from '@/contexts/auth-context'
import { isSsoMode } from '@/lib/auth-mode'
import { getAuthToken, isCurrentSessionToken } from '@/lib/auth-token'

/**
 * Cache of the last successful Better Auth session response in localStorage.
 *
 * Used to seed `authClient.$store.atoms.session` on app start so the auth gate
 * doesn't redirect to the login screen when offline (THU-580). Better Auth's
 * `useSession` requires a network round-trip on mount; without a seed, the
 * offline fetch fails and `data` stays null, which the gate treats as logged-out.
 *
 * Lifecycle:
 *  - written from `AuthProvider` whenever the session atom receives non-null data
 *  - cleared on 401 (token rejection) and on logout/wipe (via `clearLocalData`)
 *
 * Stored in localStorage to match the existing pattern in `auth-token.ts`. Note
 * that this widens the localStorage exfil surface from the bare bearer token to
 * the full user profile (id, email, name, `isAnonymous`) — same exposure class
 * as the token itself, but more identifying if an attacker gets read access.
 */

const sessionCacheKey = 'thunderbolt_session_cache'
const sessionCacheListeners = new Set<() => void>()

/** Subscribes to cached-session changes in this window and other tabs. */
export const subscribeCachedSession = (listener: () => void): (() => void) => {
  sessionCacheListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === sessionCacheKey || event.key === null) {
      listener()
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    sessionCacheListeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

/**
 * Shape of the payload as it exists in localStorage — a JSON-serialized subset
 * of Better Auth's `Session`. `Date` fields (e.g. `session.expiresAt`) round-
 * trip to ISO strings through `JSON.stringify`, so `expiresAt` is widened to
 * `string | number | Date`. Everything else is `Partial` because the localStorage
 * value predates our writer contract (older shapes, corruption, manual edits) —
 * reads are validated at runtime by {@link isCachedSessionValid}.
 */
export type CachedSessionData = {
  user?: Partial<Session['user']>
  session?: Partial<Omit<Session['session'], 'expiresAt'>> & { expiresAt?: string | number | Date }
}

/** Read the cached session, or null when absent / malformed. */
export const getCachedSession = (): CachedSessionData | null => {
  try {
    const raw = localStorage.getItem(sessionCacheKey)
    if (!raw) {
      return null
    }
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as CachedSessionData
    }
    return null
  } catch {
    return null
  }
}

/** The account last cached for the stored bearer token, kept after the cache is cleared. */
let tokenAccount: { bearer: string; user: NonNullable<CachedSessionData['user']> } | null = null

const rememberTokenAccount = (data: CachedSessionData | null) => {
  const bearer = getAuthToken()
  if (bearer && data?.user && isCurrentSessionToken(data.session?.token)) {
    tokenAccount = { bearer, user: data.user }
  }
}

/**
 * The account the stored bearer token belongs to, as far as this device knows. A null session clears
 * the cache, often before the 401 that ends the session is handled, so the account is remembered past
 * that clear. Only the token it was cached for gets it back, so another account never shows.
 */
export const getStoredTokenAccount = (): CachedSessionData['user'] => {
  const cached = getCachedSession()
  rememberTokenAccount(cached)
  if (cached?.user) {
    return cached.user
  }
  const bearer = getAuthToken()
  return bearer && tokenAccount?.bearer === bearer ? tokenAccount.user : undefined
}

/** Persist the latest session payload. Silently no-ops if localStorage rejects the write. */
export const setCachedSession = (data: CachedSessionData): void => {
  rememberTokenAccount(data)
  try {
    localStorage.setItem(sessionCacheKey, JSON.stringify(data))
    sessionCacheListeners.forEach((listener) => listener())
  } catch {
    // Quota exceeded or storage unavailable — caching is best-effort.
  }
}

/** Remove any cached session (used on logout, 401, and full wipe). */
export const clearCachedSession = (): void => {
  rememberTokenAccount(getCachedSession())
  localStorage.removeItem(sessionCacheKey)
  sessionCacheListeners.forEach((listener) => listener())
}

/**
 * True when the cached payload has a `session.expiresAt` in the future.
 *
 * Called before seeding the atom so an offline device past the token's TTL
 * doesn't boot as logged in (THU-580 review). A cache without a parseable
 * `expiresAt` is treated as invalid — likely an older payload shape, and a
 * fresh `/get-session` is safer than trusting it.
 */
export const isCachedSessionValid = (cached: CachedSessionData): boolean => {
  if (!cached.session?.expiresAt) {
    return false
  }
  const expiresAt = new Date(cached.session.expiresAt).getTime()
  return Number.isFinite(expiresAt) && expiresAt > Date.now()
}

/** Cookie-only SSO is revalidated online; bearer payloads must identify the current signed token. */
export const isCurrentSession = (token: string | undefined): boolean =>
  isCurrentSessionToken(token) || (!getAuthToken() && isSsoMode() && Boolean(token))

/**
 * The cached session, when it may stand in for `/get-session` until the server answers: unexpired,
 * and for the stored bearer token (or, in SSO mode, the cookie).
 */
export const getUsableCachedSession = (): CachedSessionData | null => {
  const cached = getAuthToken() || isSsoMode() ? getCachedSession() : null
  return cached && isCachedSessionValid(cached) && isCurrentSession(cached.session?.token) ? cached : null
}
