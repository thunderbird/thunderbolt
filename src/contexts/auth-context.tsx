/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useHttpClient } from '@/contexts/http-client-context'
import type { HttpClient } from '@/lib/http'
import { useConfigStore } from '@/api/config-store'
import { powersyncCredentialsInvalid } from '@/db/powersync/connector'
import { getActiveLocale } from '@/i18n/active-locale'
import { usePowerSyncCredentialsInvalidListener } from '@/hooks/use-powersync-credentials-invalid-listener'
import { appVersionHeader } from '@/lib/app-version'
import { handleAppVersionUnsupported } from '@/lib/app-version-unsupported'
import { isSsoMode } from '@/lib/auth-mode'
import { markSessionEnded } from '@/lib/session-ended'
import {
  captureAuthRequestLifetime,
  clearAuthToken,
  getAuthToken,
  invalidateAuthRequests,
  isCurrentAuthRequest,
  onAuthTokenChangedInOtherTab,
  setAuthToken,
  subscribeAuthToken,
} from '@/lib/auth-token'
import {
  bindLocalData,
  getLocalDataStatus,
  isOpenLocalDataAnonymous,
  releaseSignedOutLocalData,
  subscribeLocalDataStatus,
} from '@/lib/local-data-owner'
import { getPlatform } from '@/lib/platform'
import { clearIdentityScopedMemory } from '@/lib/identity-memory'
import {
  clearCachedSession,
  getCachedSession,
  getStoredTokenAccount,
  getUsableCachedSession,
  isCurrentSession,
  setCachedSession,
} from '@/lib/session-cache'
import { resolveAbsoluteBackendUrl } from '@/lib/url-utils'
import { signOutAndLeave } from '@/lib/sign-out'
import { anonymousClient, emailOTPClient, inferAdditionalFields } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'
import { consumePendingSsoPromotion } from '@/lib/analytics/anonymous-promotion-sso-bridge'
import { LocalDataSwitchScreen } from '@/components/local-data-switch-screen'
import {
  getLocalSetting,
  isCurrentServer,
  markServerAuthenticated,
  onServerChangedInOtherTab,
} from '@/stores/local-settings-store'
import { setSyncSetupPending } from '@/stores/sync-setup-store'
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'

/**
 * Create an auth client instance with the given base URL
 *
 * Uses Bearer token authentication for all platforms, storing tokens
 * in the settings database for persistence across app restarts.
 */
export const createAuthClientInstance = (cloudUrl: string, ssoMode = isSsoMode()) => {
  // Better Auth requires a base URL even when its transport is entirely local.
  const baseURL = `${resolveAbsoluteBackendUrl(cloudUrl || 'https://standalone.invalid/v1')}/api/auth`
  const platform = getPlatform()

  const client = createAuthClient({
    baseURL,
    basePath: '/v1/api/auth',
    plugins: [
      emailOTPClient(),
      anonymousClient(),
      // The backend adds the caller's org roles to every session read over HTTP.
      inferAdditionalFields({ user: { roles: { type: 'string[]', required: false, input: false } } }),
    ],
    fetchOptions: cloudUrl ? buildFetchOptions(platform, ssoMode, cloudUrl) : { customFetchImpl: standaloneAuthFetch },
    // Skip focus refetches to avoid spending rate-limit budget on every tab switch.
    // The refresh manager skips offline checks, but still refetches on reconnect
    // and cross-tab broadcasts so cached sessions recover when the network returns.
    sessionOptions: {
      refetchOnWindowFocus: false,
      refetchWhenOffline: false,
    },
  })

  if (cloudUrl) {
    hydrateSessionFromCache(client, cloudUrl)
  } else {
    const session = client.$store.atoms.session
    session.set({ ...session.get(), data: null, isPending: false })
  }
  bindSessionToLocalData(client, cloudUrl)
  return client
}

/** An offline auth adapter: session reads are signed out, and account operations require server setup. */
export const standaloneAuthFetch = async (input: string | URL | Request): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input.toString())
  if (url.pathname.endsWith('/get-session')) {
    return Response.json(null)
  }
  return Response.json(
    { code: 'SERVER_NOT_CONFIGURED', message: 'Select a Thunderbolt server before signing in' },
    { status: 503 },
  )
}

type SessionState = {
  data: Session | null
  isPending: boolean
  isRefetching: boolean
  error: { status?: number } | null
}

/** No session, and the request for it failed without the server saying who is signed in (when offline, for example). */
const isSessionUnknown = (state: Pick<SessionState, 'data' | 'isPending' | 'error'>): boolean =>
  !state.data?.user?.id && !state.isPending && !!state.error && state.error.status !== 401

/**
 * Bind every session the client learns about to the open slot, synchronously and before React
 * renders it, so a session for one account never sees another account's local data.
 * The subscription lives as long as the client, like the cache seed above.
 */
const bindSessionToLocalData = (client: ReturnType<typeof createAuthClient>, cloudUrl: string) => {
  client.$store.atoms.session.subscribe((state: SessionState) => {
    if (!isCurrentServer(cloudUrl)) {
      return
    }
    const user = state.data?.user
    if (!user?.id) {
      // Only the server saying nobody is signed in releases the slot; a failed request says nothing.
      if (!state.isPending && !isSessionUnknown(state)) {
        releaseSignedOutLocalData()
      }
      return
    }
    // Better Auth publishes the session it already holds again whenever a refetch starts or fails. A
    // sign-in may have bound another account since (an OTP promotion), so that held session must not bind.
    if (state.isRefetching || state.error) {
      return
    }
    // The cached seed binds too, in SSO mode as well. When `/get-session` later names another
    // account, this binds that one, which starts a switch.
    bindLocalData(user.id, { isAnonymous: user.isAnonymous })
  })
}

/**
 * Seed Better Auth's session atom from the localStorage cache so the app can
 * boot offline for previously-authenticated users.
 *
 * Without this, the gate-protected routes redirect to /sign-in whenever the
 * initial `/get-session` request fails (THU-580). Better Auth's `useAuthQuery`
 * preserves non-null `data` on non-401 errors, so the cached value survives the
 * failing offline fetch and is replaced as soon as a real refetch succeeds
 * (Better Auth's online listener fires this automatically when the network
 * returns).
 *
 * An expired cache is discarded rather than seeded: if the device has been
 * offline past `session.expiresAt`, every subsequent API call would 401
 * anyway, so it's safer to force a fresh `/get-session` than to flash a
 * logged-in UI that will be torn down moments later.
 *
 * Only the seed is synchronous (no lifecycle to clean up). Persisting future
 * updates is wired in {@link subscribeSessionCachePersist} from the provider so
 * the listener is released when the auth client is replaced.
 */
export const hydrateSessionFromCache = (
  client: ReturnType<typeof createAuthClient>,
  cloudUrl = getLocalSetting('cloudUrl'),
) => {
  if (!isCurrentServer(cloudUrl) || (!getAuthToken() && !isSsoMode())) {
    return
  }
  const cached = getUsableCachedSession()
  if (!cached) {
    clearCachedSession()
    return
  }
  const sessionAtom = client.$store.atoms.session
  sessionAtom.set({
    ...sessionAtom.get(),
    data: cached,
    isPending: false,
  })
}

/**
 * Show a removed bearer token as signed out. Removing it marks every auth request in flight as
 * stale, so a session check that was about to answer null is dropped, and without this the
 * session would stay as it was: the cached user on screen, or pending with nothing left to
 * settle it. A cookie-only session never had a token, so it is left alone.
 */
export const subscribeSignOutOnTokenClear = (client: ReturnType<typeof createAuthClient>): (() => void) => {
  let previousToken = getAuthToken()
  return subscribeAuthToken(() => {
    const token = getAuthToken()
    const removed = Boolean(previousToken) && !token
    previousToken = token
    const sessionAtom = client.$store.atoms.session
    const state = sessionAtom.get()
    // A failed request leaves an error that keeps the open slot waiting for the network.
    if (!removed || (!state.data && !state.isPending && !state.error)) {
      return
    }
    sessionAtom.set({ ...state, data: null, isPending: false, isRefetching: false, error: null })
  })
}

/**
 * Subscribe to the session atom and mirror every authenticated payload back to
 * the localStorage cache so the next offline boot has fresh user data.
 *
 * Returns the nanostores unsubscribe so the caller can release the listener
 * when the auth client is replaced — without this, swapping `cloudUrl` would
 * leak the old client + its refresh manager forever.
 *
 * Only payloads with both `user` and `session` are persisted. Better Auth's
 * refresh manager normalizes empty responses to `null` on its own refetch path
 * but the initial `useAuthQuery` `onSuccess` writes the raw server payload, so
 * `{ user: null, session: null }` can transit the atom — we filter it out here
 * to avoid caching a payload that would only resurrect as a logged-out flash on
 * the next boot. A completed, successful signed-out response clears the cache;
 * pending requests and network failures preserve offline access.
 */
export const subscribeSessionCachePersist = (
  client: ReturnType<typeof createAuthClient>,
  cloudUrl = getLocalSetting('cloudUrl'),
): (() => void) => {
  return client.$store.atoms.session.subscribe((state) => {
    if (!isCurrentServer(cloudUrl)) {
      return
    }
    const data = state.data
    if (data?.user && data?.session && isCurrentSession(data.session.token)) {
      markServerAuthenticated()
      setCachedSession(data)
    } else if (!state.isPending && !state.isRefetching && !state.error) {
      clearCachedSession()
    }
  })
}

/** The headers every Better Auth request must carry. `buildFetchOptions` sets them on each request. */
export const authRequestHeaders = (
  extra: Record<string, string> = {},
  platform: string = getPlatform(),
): Record<string, string> => ({
  'X-Client-Platform': platform,
  'X-App-Language': getActiveLocale(),
  ...appVersionHeader(),
  ...extra,
})

/**
 * Sign-in endpoints answer a failed attempt with 401. That says nothing about a
 * session the device already holds (a signed-in user confirming it's them, or
 * trying a passkey), so it must not be read as that session expiring.
 */
const signInPaths = ['/sign-in/email-otp', '/passkey/verify-authentication']

const isSignInRequest = (url: URL | string | undefined): boolean =>
  url !== undefined && signInPaths.some((path) => new URL(url, 'http://localhost').pathname.endsWith(path))

// Only account entry requests sync. Identity confirmation uses the same OTP endpoint.
const syncRequests = new WeakMap<Headers, () => void>()

/** Associate the account-entry attempt with the exact request Better Auth will validate. */
export const requestSyncOnSignIn = (commit: () => void) => (request: { headers: Headers }) => {
  syncRequests.set(request.headers, commit)
}

type AuthRequest = { headers: Headers; url?: URL | string; signal?: AbortSignal }

/** Sign-in requests sent so far, so the boot check can tell that one started while it waited. */
let signInRequestsSent = 0

export const buildFetchOptions = (platform: string, ssoMode = isSsoMode(), cloudUrl = getLocalSetting('cloudUrl')) => {
  const lifetimes = new WeakMap<Headers, () => boolean>()
  const assertCurrentRequest = (request: AuthRequest) => {
    if (
      !isCurrentServer(cloudUrl) ||
      request.signal?.aborted ||
      lifetimes.get(request.headers)?.() === false ||
      !isCurrentAuthRequest(request.headers)
    ) {
      // Returning from a hook still lets Better Auth publish the stale payload
      // to its session atom. Reject before either success or 401 can reach it.
      throw new DOMException('Auth session changed while the request was pending', 'AbortError')
    }
  }
  return {
    credentials: (ssoMode ? 'include' : 'omit') as RequestCredentials,
    // Applied per request instead of through `headers` so the locale is re-read on
    // every call, not frozen at client construction before the synced setting hydrates.
    onRequest: (ctx: { headers: Headers; url?: URL | string }) => {
      if (!isCurrentServer(cloudUrl)) {
        throw new DOMException('The selected server changed', 'AbortError')
      }
      if (isSignInRequest(ctx.url)) {
        signInRequestsSent += 1
      }
      lifetimes.set(ctx.headers, captureAuthRequestLifetime())
      for (const [key, value] of Object.entries(authRequestHeaders({}, platform))) {
        ctx.headers.set(key, value)
      }
    },
    auth: {
      type: 'Bearer' as const,
      token: () => (isCurrentServer(cloudUrl) ? (getAuthToken() ?? '') : ''),
    },
    onResponse: (ctx: { response: Response; request: AuthRequest }) => {
      assertCurrentRequest(ctx.request)
    },
    onSuccess: (ctx: { response: Response; request: AuthRequest }) => {
      assertCurrentRequest(ctx.request)
      const token = ctx.response.headers.get('set-auth-token')
      if (token) {
        // Both sync setup and token observers can unmount the form. Commit first
        // so that cleanup cannot abort an already accepted passkey or email code.
        const commit = syncRequests.get(ctx.request.headers)
        if (commit) {
          commit()
          setSyncSetupPending(true)
        }
        setAuthToken(token, cloudUrl)
      }
    },
    onError: (ctx: { response: Response; request: AuthRequest }) => {
      assertCurrentRequest(ctx.request)
      // A 426 from our backend means this build is below the enforced minimum —
      // flip into the upgrade blocker (mirrors the 401 → session_expired dispatch
      // below). Status-only: the response body belongs to Better Auth here.
      if (ctx.response.status === 426) {
        handleAppVersionUnsupported(ctx.response.status)
        return
      }
      if (ctx.response.status !== 401 || isSignInRequest(ctx.request.url)) {
        return
      }
      // Only a 401 against an existing token signals a real session expiry. A 401 from
      // sign-in/OTP-verify (no stored token) must NOT trigger the modal.
      if (getAuthToken()) {
        // Event name + reason kept in sync with src/db/powersync/connector.ts. Fires on Better Auth's
        // session validation (mount + reconnect), which detects expiry well before PowerSync's
        // credential refresh kicks in — cuts boot-time delay from seconds to milliseconds.
        // Dispatched before anything is cleared, so the listener still sees the refused token
        // and the cached account it names.
        window.dispatchEvent(new CustomEvent(powersyncCredentialsInvalid, { detail: { reason: 'session_expired' } }))
        // The listener clears the token, then asks whether this device was revoked. Clearing again
        // would discard that answer, so clear only when no listener did.
        if (getAuthToken()) {
          clearAuthToken()
        }
      } else if (isSsoMode() && getCachedSession()?.session?.token) {
        invalidateAuthRequests()
      }
      // An unauthenticated session probe may fail during a valid sign-in.
      // It has no identity to invalidate, so it must not cancel that sign-in.
      clearCachedSession()
    },
  }
}

/**
 * Ask the server whether this device's session is still alive. A 401 is handled by the
 * HttpClient's afterResponse hook, and a revoked device's 403 too. Better Auth answers a
 * session it no longer knows with 200 and a null body, so that case is reported here: a
 * stored token the server does not recognise is an expired session.
 */
export const checkSessionOnBoot = async (
  httpClient: HttpClient,
  pathname = window.location.pathname,
): Promise<void> => {
  // A callback page finishes a flow the stored session started. Ending that session here would drop
  // the flow's state in the other tabs. The next launch, or sync's own 401, checks it instead.
  if (pathname === '/oauth/callback') {
    return
  }
  const token = getAuthToken()
  const signInsBefore = signInRequestsSent
  try {
    // Runs without a token too, so a revoked device hears its 403. Only a token needs the body.
    const response = await httpClient.get('api/auth/get-session')
    if (!token) {
      return
    }
    const session: unknown = await response.json()
    // A sign-in or sign-out while the request was in flight makes the answer stale. So does a
    // sign-in still waiting for its answer: clearing the token now would cancel it.
    if (session === null && getAuthToken() === token && signInRequestsSent === signInsBefore) {
      // Read once the token is known unchanged: a session read meanwhile may have cached its account.
      const user = getStoredTokenAccount()
      if (!(user?.isAnonymous ?? isOpenLocalDataAnonymous())) {
        markSessionEnded(user?.email ?? undefined)
      }
      window.dispatchEvent(new CustomEvent(powersyncCredentialsInvalid, { detail: { reason: 'session_expired' } }))
    }
  } catch {
    // Other failures (offline, server down) say nothing about the session.
  }
}

export type AuthClient = ReturnType<typeof createAuthClientInstance>
export type Session = AuthClient['$Infer']['Session']
export type User = Session['user']

type AuthContextType = {
  authClient: AuthClient
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined)

type AuthProviderProps = {
  children: ReactNode
  /** Override auth client for testing */
  authClient?: AuthClient
  cloudUrl?: string
}

export const AuthProvider = ({ children, cloudUrl, authClient: overrideClient }: AuthProviderProps) => {
  useConfigStore((state) => state.config.authMode)
  const ssoMode = isSsoMode()

  const value = useMemo(() => {
    if (overrideClient) {
      return { authClient: overrideClient }
    }

    const client = createAuthClientInstance(cloudUrl ?? '', ssoMode)
    return { authClient: client }
  }, [cloudUrl, overrideClient, ssoMode])

  // Persist session updates back to the localStorage cache, and show a cleared token as signed
  // out. Scoped to an effect so the listeners are released when `value` is replaced — otherwise
  // a cloudUrl change would keep the old client's refresh manager alive forever.
  // Skipped when the auth client is an injected test override (no `$store`).
  useEffect(() => {
    const client = value?.authClient
    if (!client?.$store) {
      return
    }
    const stopCachePersist = subscribeSessionCachePersist(client, cloudUrl ?? '')
    const stopSignOutOnTokenClear = subscribeSignOutOnTokenClear(client)
    return () => {
      stopCachePersist()
      stopSignOutOnTokenClear()
    }
  }, [value, cloudUrl])

  // The credentials-invalid listener resets the app when the account is deleted elsewhere or the
  // device is revoked, and clears the token when the session expires. It mounts after the
  // subscriptions above, so a rejection held from before mount, which it handles at once, still
  // shows the cleared token as signed out.
  usePowerSyncCredentialsInvalidListener()

  // Consume the boolean SSO conversion marker once after returning from sign-in.
  const ssoPromotionConsumedRef = useRef(false)
  useEffect(() => {
    if (!cloudUrl || !value.authClient || ssoPromotionConsumedRef.current) {
      return
    }
    ssoPromotionConsumedRef.current = true
    void consumePendingSsoPromotion(value.authClient).catch((error) => {
      console.warn('Could not record sign-in conversion', error)
    })
  }, [value, cloudUrl])

  // Check the session on mount via HttpClient — session_expired on a 401 or on a null session
  // for a stored token, or device_revoked on a 403 for a revoked device.
  // Runs without a token too: a revoked device whose token an earlier 401 cleared still
  // gets its 403. Avoids Better Auth's auth client to sidestep its internal retry path.
  // Ref guards against StrictMode's double mount.
  const httpClient = useHttpClient()
  const sessionCheckClientRef = useRef<AuthClient | null>(null)
  useEffect(() => {
    if ((!cloudUrl && !overrideClient) || sessionCheckClientRef.current === value.authClient) {
      return
    }
    sessionCheckClientRef.current = value.authClient
    void checkSessionOnBoot(httpClient)
  }, [value, httpClient, cloudUrl, overrideClient])

  // Cross-tab auth-token sync: another tab's token change propagates via storage events.
  //   - Token rotated (next truthy, changed): reload to pick up the new session identity.
  //   - Token cleared (next falsy, prev truthy): sign-out in another tab → dispatch the same
  //     `powersync_credentials_invalid` event the 401 handler above uses so the existing flow
  //     (sign-in modal + sync teardown) takes over. Event name kept in sync with
  //     `src/db/powersync/connector.ts`.
  useEffect(() => {
    const unsubscribeServer = onServerChangedInOtherTab(() => {
      setSyncSetupPending(false)
      clearIdentityScopedMemory()
      window.location.reload()
    })
    const unsubscribeToken = onAuthTokenChangedInOtherTab((next, prev) => {
      setSyncSetupPending(false)
      if (next && next !== prev) {
        // Cross-tab rotation may swap in a different user identity; wipe the
        // cache so the reloaded tab doesn't seed the previous user's session
        // under the new token before /get-session lands.
        clearIdentityScopedMemory()
        clearCachedSession()
        window.location.reload()
        return
      }
      if (!next && prev) {
        clearIdentityScopedMemory()
        window.dispatchEvent(new CustomEvent(powersyncCredentialsInvalid, { detail: { reason: 'session_expired' } }))
      }
    })
    return () => {
      unsubscribeServer()
      unsubscribeToken()
    }
  }, [])

  return (
    <AuthContext.Provider value={value}>
      <LocalDataGate>{children}</LocalDataGate>
    </AuthContext.Provider>
  )
}

/** How long the offline wait pauses after a failed session request before trying again. */
const sessionRetryIntervalMs = 30_000

/**
 * Shows the app once the open slot is `ready`, and `LocalDataSwitchScreen` until then. The screen says
 * the app is waiting for the network when a slot with an owner stays `unbound` because the session
 * request failed.
 */
const LocalDataGate = ({ children }: { children: ReactNode }) => {
  // Better Auth's callable proxy has a non-string `name`; React's dev prop formatter cannot inspect it.
  const authClient = useAuth()
  const localDataStatus = useSyncExternalStore(subscribeLocalDataStatus, getLocalDataStatus)
  const session = authClient.useSession()
  const isUnknown = isSessionUnknown(session)
  // The refetch on reconnect clears the error while it runs, so once the wait shows, it stays until the slot is ready.
  const [hasWaited, setHasWaited] = useState(false)
  const isWaitingForNetwork = localDataStatus === 'unbound' && (isUnknown || hasWaited)
  if (isWaitingForNetwork && !hasWaited) {
    setHasWaited(true)
  }

  // Better Auth refetches only on `online`, which never comes when the device is online and the server is down.
  const { refetch, isRefetching } = session
  useEffect(() => {
    if (!isWaitingForNetwork || isRefetching) {
      return
    }
    const retry = setTimeout(() => void refetch(), sessionRetryIntervalMs)
    return () => clearTimeout(retry)
  }, [isWaitingForNetwork, isRefetching, refetch])

  if (localDataStatus === 'ready') {
    return children
  }
  const signOut = () =>
    signOutAndLeave(authClient, async () => {
      clearAuthToken()
      clearCachedSession()
    })
  return (
    <LocalDataSwitchScreen
      hasFailed={localDataStatus === 'failed'}
      isWaitingForNetwork={isWaitingForNetwork}
      onSignOut={signOut}
    />
  )
}

export const useAuth = () => {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context.authClient
}
