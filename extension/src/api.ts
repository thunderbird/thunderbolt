/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { appVersion, cloudUrl } from './config'

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type CodeRequestResult = { status: 'sent'; challengeToken: string } | { status: 'waitlisted' }

/** Thrown when the backend rejects the bearer token, so the caller can drop it and sign in again. */
export class UnauthorizedError extends Error {}

const jsonHeaders = (extra: Record<string, string> = {}) => ({
  'Content-Type': 'application/json',
  'X-App-Version': appVersion,
  ...extra,
})

const readErrorMessage = async (response: Response): Promise<string> => {
  const body: unknown = await response.json().catch(() => null)
  if (body && typeof body === 'object') {
    const { message, code, error } = body as Record<string, unknown>
    const detail = [message, code, error].find((value) => typeof value === 'string')
    if (detail) {
      return detail as string
    }
  }
  return `Request failed (${response.status})`
}

/**
 * Asks the backend to email a sign-in code, the same way the app's sign-in form does.
 * Addresses not yet approved off the waitlist get no code, and so no challenge token.
 */
export const requestSignInCode = async (email: string, fetchFn: FetchFn = fetch): Promise<CodeRequestResult> => {
  const response = await fetchFn(`${cloudUrl}/waitlist/join`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ email }),
  })
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
  const body = (await response.json()) as { challengeToken?: string }
  return body.challengeToken ? { status: 'sent', challengeToken: body.challengeToken } : { status: 'waitlisted' }
}

/** Exchanges the emailed code for a Better Auth bearer token (returned in `set-auth-token`). */
export const verifySignInCode = async (
  email: string,
  otp: string,
  challengeToken: string,
  fetchFn: FetchFn = fetch,
): Promise<string> => {
  const response = await fetchFn(`${cloudUrl}/api/auth/sign-in/email-otp`, {
    method: 'POST',
    headers: jsonHeaders({ 'x-challenge-token': challengeToken }),
    body: JSON.stringify({ email, otp }),
  })
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
  const token = response.headers.get('set-auth-token')
  if (!token) {
    throw new Error('Signed in, but the server returned no token')
  }
  return token
}

/** Ends the session server-side. The caller clears the local token whatever the outcome. */
export const signOut = async (token: string, fetchFn: FetchFn = fetch): Promise<void> => {
  await fetchFn(`${cloudUrl}/api/auth/sign-out`, {
    method: 'POST',
    headers: jsonHeaders({ Authorization: `Bearer ${token}` }),
    body: '{}',
  })
}

/** Wraps fetch with the version header and turns a 401 into `UnauthorizedError`. */
export const createBackendFetch =
  (fetchFn: FetchFn = fetch): FetchFn =>
  async (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set('X-App-Version', appVersion)
    const response = await fetchFn(input, { ...init, headers })
    if (response.status === 401) {
      throw new UnauthorizedError('Session expired')
    }
    return response
  }
