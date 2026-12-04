/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@/i18n'
import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import type { AuthClient } from '@/contexts'
import { isAKUnverified } from '@/crypto'
import { getAuthToken } from '@/lib/auth-token'

/**
 * Client surface the device-grant calls depend on. Narrowed to `$fetch` so the
 * approval logic can be unit-tested with a tiny fake instead of the whole auth
 * client (DI over module mocking).
 */
export type DeviceGrantClient = Pick<AuthClient, '$fetch'>

/** Device-authorization record status returned by Better Auth's `GET /device`. */
export type DeviceCodeStatus = 'pending' | 'approved' | 'denied'

/** Why a device-grant call could not complete, with user-facing copy. */
export type DeviceGrantFailure = {
  reason: 'expired' | 'invalid' | 'rateLimited' | 'unavailable' | 'unverifiedDevice'
  message: string
}

/**
 * Neither result says anything about the code. `sessionRejected`: the server refused the session,
 * or the browser dropped its token mid-call, so the user signs in again. `sessionChanged`: the
 * browser now holds a different token, possibly for the same session, so the page claims again.
 */
type SessionLost = { reason: 'sessionRejected' } | { reason: 'sessionChanged' }

export type VerifyResult =
  | { ok: true; status: DeviceCodeStatus }
  | ({ ok: false } & DeviceGrantFailure)
  | ({ ok: false } & SessionLost)

export type ActionResult = { ok: true } | ({ ok: false } & DeviceGrantFailure) | ({ ok: false } & SessionLost)

const failureMessages = {
  expired: msg`This sign-in request has expired. Start a new one from your terminal.`,
  invalid: msg`That code isn't valid or has already been used. Check your terminal and try again.`,
  rateLimited: msg`Too many requests. Please try again in a moment.`,
  unavailable: msg`The sign-in service is unavailable right now. Check your connection and try again.`,
  unverifiedDevice: msg`This device can't approve sign-ins because its encryption keys couldn't be verified. Approve from a device that was trusted before.`,
} satisfies Record<DeviceGrantFailure['reason'], MessageDescriptor>

/** Better Fetch's error object. Its `error` field holds Better Auth's OAuth error code, or the transport error. */
type FetchError = { status: number; error?: unknown }

/**
 * Turn a failed device-grant call into a typed result. An abort means the session ended or
 * changed mid-call. A thrown error or a 5xx means the service is unavailable, a 401 that the
 * session is gone, and a 429 a rate limit. Otherwise Better Auth's OAuth body
 * (`{ error, error_description }`) tells an expired code from an invalid one.
 */
const toFailure = (error: FetchError | null): DeviceGrantFailure | SessionLost => {
  if (!error) {
    return { reason: 'invalid', message: i18n._(failureMessages.invalid) }
  }

  // buildFetchOptions (auth-context.tsx) throws this when the token changed while the call was in flight.
  if (error.error instanceof DOMException && error.error.name === 'AbortError') {
    return { reason: getAuthToken() ? 'sessionChanged' : 'sessionRejected' }
  }

  if (error.status === 0 || error.status >= 500) {
    console.error('Device grant request failed', error.error instanceof Error ? error.error : error)
    return { reason: 'unavailable', message: i18n._(failureMessages.unavailable) }
  }

  // Better Auth's `/device/*` 401s carry no code, so any 401 here means the session is gone.
  if (error.status === 401) {
    return { reason: 'sessionRejected' }
  }

  if (error.status === 429) {
    return { reason: 'rateLimited', message: i18n._(failureMessages.rateLimited) }
  }

  const reason = error.error === 'expired_token' ? 'expired' : 'invalid'
  return { reason, message: i18n._(failureMessages[reason]) }
}

/**
 * Verify a user code and claim it for the current session. Better Auth's `GET /device`
 * binds the pending code to the authenticated caller — this claim is required before
 * approve/deny will succeed. Returns the record status (`pending` once claimed, or the
 * terminal status if it was already handled).
 */
export const verifyDeviceCode = async (client: DeviceGrantClient, userCode: string): Promise<VerifyResult> => {
  try {
    const { data, error } = await client.$fetch<{ user_code: string; status: DeviceCodeStatus }>('/device', {
      method: 'GET',
      query: { user_code: userCode },
    })
    if (error || !data) {
      return { ok: false, ...toFailure(error) }
    }
    return { ok: true, status: data.status }
  } catch (error) {
    // A throw never means a bad code: it is a transport failure or a session that ended mid-call.
    return { ok: false, ...toFailure({ status: 0, error }) }
  }
}

/**
 * Approve a claimed device-authorization request, granting the CLI a session.
 * A device whose account key is unverified refuses before any request: approvals
 * follow one rule, whether or not the approved party receives keys.
 */
export const approveDeviceCode = async (
  client: DeviceGrantClient,
  userCode: string,
  isUnverified: () => Promise<boolean> = isAKUnverified,
): Promise<ActionResult> => {
  if (await isUnverified()) {
    return { ok: false, reason: 'unverifiedDevice', message: i18n._(failureMessages.unverifiedDevice) }
  }
  return runAction(client, '/device/approve', userCode)
}

/** Deny a claimed device-authorization request. */
export const denyDeviceCode = (client: DeviceGrantClient, userCode: string): Promise<ActionResult> =>
  runAction(client, '/device/deny', userCode)

const runAction = async (client: DeviceGrantClient, path: string, userCode: string): Promise<ActionResult> => {
  try {
    const { error } = await client.$fetch<{ success: boolean }>(path, {
      method: 'POST',
      body: { userCode },
    })
    if (!error) {
      return { ok: true }
    }
    return { ok: false, ...toFailure(error) }
  } catch (error) {
    return { ok: false, ...toFailure({ status: 0, error }) }
  }
}

/** Uppercase + trim so pasted/typed codes match the terminal's display. */
export const normalizeUserCode = (raw: string): string => raw.trim().toUpperCase()
