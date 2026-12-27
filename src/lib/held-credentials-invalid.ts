/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getAuthToken } from '@/lib/auth-token'
import { getCachedSession } from '@/lib/session-cache'

/** Why the backend refused this device's credentials; the listener picks the handling from it. */
export type CredentialsInvalidReason =
  | 'account_deleted'
  | 'device_revoked'
  | 'device_id_taken'
  | 'device_id_required'
  | 'session_expired'
  | 'sync_not_permitted'

type HeldCredentialsInvalid = {
  reason: CredentialsInvalidReason
  token: string | null
  sessionId: string | null
}

let heldCredentialsInvalid: HeldCredentialsInvalid | null = null

/** The id of the session this window last cached, which every tab shares; null when there is none. */
const currentSessionId = (): string | null => getCachedSession()?.session?.id ?? null

/**
 * Hold a credentials rejection until a listener handles it. The keyless boot probe starts with the
 * database, so its answer can arrive before the app has mounted anything to listen for it, and a
 * window event is not replayed to a listener added afterwards.
 *
 * Remembers the sign-in in force: both callers report a rejection only for a request that still
 * carries the current credentials, so they are the ones the server just refused. The bearer token
 * names it in token mode; the cached session id names it in cookie (SSO) mode, where there is no token.
 */
export const holdCredentialsInvalid = (reason: CredentialsInvalidReason): void => {
  heldCredentialsInvalid = { reason, token: getAuthToken(), sessionId: currentSessionId() }
}

/**
 * Whether another sign-in has replaced the one the rejection was held under. The token and the
 * cached session are shared across tabs, so a replay would act on the new sign-in: an expired
 * session would clear it, a revocation or deletion would wipe the device under it.
 */
const isSuperseded = (held: HeldCredentialsInvalid): boolean => {
  if (held.token !== getAuthToken()) {
    return true
  }
  const sessionId = currentSessionId()
  return sessionId !== null && sessionId !== held.sessionId
}

/**
 * Take the held rejection, clearing it. The listener calls this once on mount.
 *
 * A superseded rejection is dropped for every reason, not only an expired session. Nothing is lost:
 * a revoked device or deleted account is still true on the server and is found again by the new
 * sign-in's next request, while replaying it here would wipe local data under a valid sign-in.
 */
export const takeUndeliveredCredentialsInvalid = (): CredentialsInvalidReason | null => {
  const held = heldCredentialsInvalid
  heldCredentialsInvalid = null
  return held && !isSuperseded(held) ? held.reason : null
}

/** Drop a held rejection without acting on it: the listener already has it from the live event, and tests reset with it. */
export const discardHeldCredentialsInvalid = (): void => {
  heldCredentialsInvalid = null
}
