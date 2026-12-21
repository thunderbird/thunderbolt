/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase, useHttpClient } from '@/contexts'
import { getDevice } from '@/dal'
import { setSyncEnabled } from '@/db/powersync/sync-state'
import { powersyncCredentialsInvalid } from '@/db/powersync/connector'
import { showSignInModalEvent, signInSuccessEvent } from '@/hooks/use-credential-events'
import { clearAuthToken, getAuthToken, getDeviceId } from '@/lib/auth-token'
import { clearLocalData as defaultClearLocalData } from '@/lib/cleanup'
import {
  discardHeldCredentialsInvalid,
  takeUndeliveredCredentialsInvalid,
  type CredentialsInvalidReason,
} from '@/lib/held-credentials-invalid'
import { getLocalDataStatus, isOpenLocalDataAnonymous, subscribeLocalDataStatus } from '@/lib/local-data-owner'
import { getCachedSession } from '@/lib/session-cache'
import { getSessionEnded, markSessionEnded } from '@/lib/session-ended'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useEffect, useRef, useSyncExternalStore } from 'react'

/** Where each reset lands; every other reason goes to `/`. */
const resetRedirects: Partial<Record<CredentialsInvalidReason, string>> = {
  account_deleted: '/account-deleted',
  device_revoked: '/device-revoked',
}

/**
 * Full app reset when credentials are no longer valid: disable sync, wipe encryption keys,
 * the database and browser storage, then navigate away. Leaves a clean signed-out state.
 */
const performCredentialsInvalidReset = async (
  redirectTo: string,
  clearLocalData: typeof defaultClearLocalData,
): Promise<void> => {
  await clearLocalData()
  window.location.replace(redirectTo)
}

/**
 * Listens for "credentials invalid" and triggers a full app reset in two cases:
 *
 * 1. **Event (powersyncCredentialsInvalid)** – Fired when the backend returns 410 (account
 *    deleted), 403 (device revoked), or 409 (device id taken by another user) e.g. from the
 *    account-verify endpoint during app init or from PowerSync token refresh. We just run
 *    the reset handler.
 *
 * 2. **Devices table (synced via PowerSync)** – We have a token and a device id (we consider
 *    ourselves a logged-in device). We watch the current device row:
 *    - **revokedAt set** – User revoked this device from another device; reset to /device-revoked.
 *    - **Device row missing** – Only reset if we had seen the device in this session and it
 *      then disappeared (account deleted elsewhere; PowerSync synced and wiped user data).
 *      We do not reset when the device is missing on first load: the local DB may not have
 *      synced the devices table yet, so "missing" would incorrectly clear storage and log
 *      the user out after a refresh.
 *
 * This hook must be called from AuthProvider (at the top, before the early return). When
 * the account is deleted, sync wipes the DB so settings/cloudUrl disappear, AuthProvider
 * returns null and never renders children. If the listener lived under those children, it
 * would never run. By running it inside AuthProvider before the `if (!value) return null`,
 * the listener stays active and can trigger reset even when the rest of the app doesn't
 * render.
 */
/**
 * Options bag for {@link usePowerSyncCredentialsInvalidListener}.
 *
 * `clearLocalData` is injectable so tests can stub it directly rather than
 * `mock.module('@/lib/cleanup', ...)` — module-level mocks of internal
 * shared modules leak across files under `bun test --randomize` (see
 * `docs/internals/development/testing.md` §65). Production callers don't pass it;
 * the default resolves to the real `clearLocalData` from `@/lib/cleanup`.
 */
export type UsePowerSyncCredentialsInvalidListenerOptions = {
  clearLocalData?: typeof defaultClearLocalData
}

export const usePowerSyncCredentialsInvalidListener = ({
  clearLocalData = defaultClearLocalData,
}: UsePowerSyncCredentialsInvalidListenerOptions = {}): void => {
  const db = useDatabase()
  const httpClient = useHttpClient()
  const hasTriggeredResetRef = useRef(false)
  const hasDispatchedSignInModalRef = useRef(false)
  const hadDeviceOnceRef = useRef(false)
  const deviceId = getDeviceId()
  const localDataStatus = useSyncExternalStore(subscribeLocalDataStatus, getLocalDataStatus)

  const { data = [], isFetched } = useQuery({
    queryKey: ['devices', deviceId],
    query: toCompilableQuery(getDevice(db, deviceId)),
  })

  const device = data[0] ?? null

  // Handle 401/410/403 from verify endpoint or PowerSync token refresh (event-driven).
  useEffect(() => {
    const handleReason = (reason: CredentialsInvalidReason) => {
      if (hasTriggeredResetRef.current) {
        return
      }

      if (reason === 'session_expired') {
        // A revocation or account deletion already returned above via hasTriggeredResetRef,
        // so this only guards against stacking a second sign-in modal.
        if (hasDispatchedSignInModalRef.current) {
          return
        }
        hasDispatchedSignInModalRef.current = true
        // A token still here means the server just refused it. Without one this is another tab
        // signing out, which needs no notice. An anonymous session has no account to return to.
        // A note already here came from the boot check, which read the account before the cache.
        // The cache may be gone by now, and the open slot still says whether its owner was anonymous.
        const user = getCachedSession()?.user
        if (getAuthToken() && !(user?.isAnonymous ?? isOpenLocalDataAnonymous()) && !getSessionEnded()) {
          markSessionEnded(user?.email ?? undefined)
        }
        // Clear the dead token and stop sync so PowerSync stops looping on 401s; preserve DB,
        // encryption keys, and device id. Sign-in success re-enables sync (sign-in-modal-context).
        clearAuthToken()
        void setSyncEnabled(false)
        window.dispatchEvent(new CustomEvent(showSignInModalEvent))
        // A 401 can't tell an expired session from a revoked device (revocation deletes
        // its sessions). Ask now: the session check answers a revoked device with a 403
        // that the HttpClient turns into device_revoked, wiping it. If this request is
        // lost, the startup check asks again on the next launch.
        void httpClient.get('api/auth/get-session').catch(() => {})
        return
      }

      if (reason === 'sync_not_permitted') {
        // Backend says this session may not sync (e.g. anonymous user). Disable sync locally so
        // PowerSync stops polling the token endpoint; preserve DB, encryption keys, device id,
        // and auth token. Upgrading to a real account re-enables sync via sign-in-modal-context.
        void setSyncEnabled(false)
        return
      }

      hasTriggeredResetRef.current = true
      void performCredentialsInvalidReset(resetRedirects[reason] ?? '/', clearLocalData)
    }

    const handler = (event: Event) => {
      discardHeldCredentialsInvalid()
      handleReason((event as CustomEvent<{ reason: CredentialsInvalidReason }>).detail?.reason)
    }

    window.addEventListener(powersyncCredentialsInvalid, handler)
    // A rejection reported before this listener mounted, such as the keyless boot probe's, is handled now.
    const undelivered = takeUndeliveredCredentialsInvalid()
    if (undelivered) {
      handleReason(undelivered)
    }
    return () => window.removeEventListener(powersyncCredentialsInvalid, handler)
  }, [clearLocalData, httpClient])

  // After successful re-authentication, allow a future session expiry to re-trigger the modal.
  useEffect(() => {
    const handler = () => {
      hasDispatchedSignInModalRef.current = false
    }
    window.addEventListener(signInSuccessEvent, handler)
    return () => window.removeEventListener(signInSuccessEvent, handler)
  }, [])

  // Handle device revoked or device row missing (account deleted) from synced devices table.
  useEffect(() => {
    // Only the open slot's owner may act on its device row. An account switch removes the
    // device id, so during a switch, or after one fails, a missing row is no sign of a deleted account.
    if (localDataStatus !== 'ready') {
      return
    }
    if (device != null) {
      hadDeviceOnceRef.current = true
    }

    const hasToken = Boolean(getAuthToken())

    if (hasTriggeredResetRef.current || !isFetched || !hasToken || !deviceId) {
      return
    }

    const revoked = device?.revokedAt != null
    const missingAfterHavingDevice = hadDeviceOnceRef.current && device == null

    if (revoked) {
      hasTriggeredResetRef.current = true
      void performCredentialsInvalidReset('/device-revoked', clearLocalData)
      return
    }

    if (missingAfterHavingDevice) {
      hasTriggeredResetRef.current = true
      void performCredentialsInvalidReset('/account-deleted', clearLocalData)
    }
  }, [isFetched, deviceId, device, clearLocalData, localDataStatus])
}
