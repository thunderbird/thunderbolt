/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type {
  BindChallengeResponse,
  EncryptionMetadataResponse,
  FetchEnvelopeResponse,
  MyApprovalSessionResponse,
  RegisterDeviceResponse,
  RevealApprovalSessionRequest,
  StartApprovalSessionRequest,
  WrappedKeysListResponse,
} from '../../../shared/e2ee-types.ts'
import { apiBaseUrl, backendHeaders } from '../auth/config.ts'
import { isRecord } from '../lib/json.ts'
import type { AccountFetch } from '../provider-runtime/types.ts'
import { assertSupportedAppVersion } from '../update/version-gate.ts'

/** A non-2xx answer from the backend: the status and the body's `code`, when it has one. */
export class BackendRequestError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null) {
    super(`Thunderbolt request failed (${status}${code === null ? '' : ` ${code}`})`)
    this.name = 'BackendRequestError'
    this.status = status
    this.code = code
  }
}

/** The request never got an answer: no connection, a refused redirect or a timeout. */
export class BackendNetworkError extends Error {
  constructor(cause: unknown) {
    super('Thunderbolt could not be reached', { cause })
    this.name = 'BackendNetworkError'
  }
}

export type BackendIdentity = {
  readonly backendUrl: string
  readonly bearer: string
  readonly deviceId: string
  readonly deviceName: string
}

/** A bearer-authenticated client for the backend routes `/sync` calls. */
export type BackendClient = {
  readonly get: <Body>(path: string) => Promise<Body>
  readonly post: <Body = null>(path: string, body: unknown) => Promise<Body>
  readonly put: <Body = null>(path: string, body: unknown) => Promise<Body>
}

const malformedBodyCode = 'MALFORMED_BODY'

/** Reads a JSON body. An empty one is `null`; a malformed one is `null` on an error status and an error on a 2xx. */
const readBody = async (response: Response, signal?: AbortSignal): Promise<unknown> => {
  const text = await response.text().catch((error: unknown) => {
    if (signal?.aborted) throw error
    throw new BackendNetworkError(error)
  })
  if (text === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    if (response.ok) throw new BackendRequestError(response.status, malformedBodyCode)
    return null
  }
}

const requestTimeoutMs = 30_000

/**
 * Builds the client over the CLI's session: bearer, `X-Device-ID`, `X-Device-Name` and `X-App-Version`.
 * Every request carries `signal`, so cancelling it ends a call in flight, and ends after `timeoutMs` on its own,
 * so a stalled connection cannot hold a command open.
 */
export const createBackendClient = (
  identity: BackendIdentity,
  fetchFn: AccountFetch = fetch as AccountFetch,
  signal?: AbortSignal,
  timeoutMs: number = requestTimeoutMs,
): BackendClient => {
  const send = async (path: string, init: RequestInit): Promise<unknown> => {
    const requestSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)])
    const response = await fetchFn(`${apiBaseUrl(identity.backendUrl)}/${path}`, {
      ...init,
      headers: backendHeaders({
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        Authorization: `Bearer ${identity.bearer}`,
        'X-Device-ID': identity.deviceId,
        'X-Device-Name': identity.deviceName,
      }),
      redirect: 'error',
      signal: requestSignal,
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error
      throw new BackendNetworkError(error)
    })
    await assertSupportedAppVersion(response)
    const body = await readBody(response, requestSignal)
    if (response.ok) return body
    throw new BackendRequestError(response.status, isRecord(body) && typeof body.code === 'string' ? body.code : null)
  }
  return {
    get: async <Body>(path: string) => (await send(path, { method: 'GET' })) as Body,
    post: async <Body>(path: string, body: unknown) =>
      (await send(path, { method: 'POST', body: JSON.stringify(body) })) as Body,
    put: async <Body>(path: string, body: unknown) =>
      (await send(path, { method: 'PUT', body: JSON.stringify(body) })) as Body,
  }
}

/** Registers this device, or puts it back to pending with a fresh request. */
export const registerDevice = (
  client: BackendClient,
  body: { deviceId: string; publicKey: string; mlkemPublicKey: string; name?: string },
): Promise<RegisterDeviceResponse> => client.post<RegisterDeviceResponse>('devices', body)

/** This device's envelope: 404 while pending, 422 once denied. */
export const fetchMyEnvelope = (client: BackendClient): Promise<FetchEnvelopeResponse> =>
  client.get<FetchEnvelopeResponse>('devices/me/envelope')

/** A sealed nonce only this row's private key can open, for rebinding a new session to it. */
export const fetchBindChallenge = (client: BackendClient): Promise<BindChallengeResponse> =>
  client.get<BindChallengeResponse>('devices/me/bind-challenge')

/** The account's wrapped keys. */
export const fetchWrappedKeys = (client: BackendClient): Promise<WrappedKeysListResponse> =>
  client.get<WrappedKeysListResponse>('encryption/keys')

/** The account's encryption metadata: the canary, anchor and scheme version. */
export const fetchEncryptionMetadata = (client: BackendClient): Promise<EncryptionMetadataResponse> =>
  client.get<EncryptionMetadataResponse>('encryption/canary')

/** Commits this device to the approval code exchange. */
export const startApprovalSession = async (client: BackendClient, body: StartApprovalSessionRequest): Promise<void> => {
  await client.post('devices/me/approval-session', body)
}

/** This device's approval session, with the approver's challenge once it arrives. */
export const fetchMyApprovalSession = (client: BackendClient): Promise<MyApprovalSessionResponse> =>
  client.get<MyApprovalSessionResponse>('devices/me/approval-session')

/** Reveals the nonce the commitment was made over, once the code is on screen. */
export const revealApprovalSession = async (
  client: BackendClient,
  body: RevealApprovalSessionRequest,
): Promise<void> => {
  await client.post('devices/me/approval-session/reveal', body)
}

/** Puts this device back to account-only. The cancel is unscoped: it carries no `pendingSince`. */
export const cancelPending = async (client: BackendClient): Promise<void> => {
  await client.post('devices/me/cancel-pending', {})
}

/** The signed-in user's id, from the session check. */
export const getSessionUserId = async (client: BackendClient): Promise<string> => {
  const session = await client.get<unknown>('api/auth/get-session')
  const user = isRecord(session) ? session.user : null
  if (isRecord(user) && typeof user.id === 'string') return user.id
  throw new Error('The Thunderbolt session has no user.')
}
