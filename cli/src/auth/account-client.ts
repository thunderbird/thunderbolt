/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { randomBytes, randomUUID } from 'node:crypto'
import { toError } from '@earendil-works/pi-agent-core'
import { abortable } from '../lib/abort.ts'
import { isRecord } from '../lib/json.ts'
import type {
  AccountActions,
  AccountFetch,
  CliAuth,
  ProviderRuntimeError,
  SessionCredential,
} from '../provider-runtime/types.ts'
import { isSessionRejection } from '../provider-runtime/session-rejection.ts'
import { providerRuntimeError } from '../provider-runtime/types.ts'
import { createDeviceKeys } from '../sync/device-keys.ts'
import { BackendRequestError, createBackendClient } from '../sync/encryption-client.ts'
import { forgetRevokedDevice, isDeviceRevoked } from '../sync/revocation.ts'
import { assertSupportedAppVersion } from '../update/version-gate.ts'
import { apiBaseUrl, authBaseUrl, backendHeaders } from './config.ts'
import { systemClock } from './device-grant.ts'
import { createHttpTransport } from './http-transport.ts'
import { createTerminalQrBlock, performLogin } from './login.ts'
import { isConfirmedLogoutPersistenceError, performLogout } from './logout.ts'
import { compareAndSetAuthConfig, loadAuthConfig, toAuth, type AuthStateExpectation } from './token-store.ts'

type AccountClientError = Error & ProviderRuntimeError

export type CliDeviceMetadata = {
  readonly deviceName: string
}

/** What the CLI calls itself on the backend. */
export const cliDeviceMetadata: CliDeviceMetadata = { deviceName: 'Thunderbolt CLI' }

export type AccountActionDependencies = {
  readonly backendUrl: string
  readonly metadata: CliDeviceMetadata
  readonly fetchFn?: AccountFetch
  readonly patToken?: string
}

const defaultRegistrationTimeoutMs = 10_000

/** Keys never outlive the session and the device id they were approved for. */
const forgetDeviceKeys = (): Promise<void> => createDeviceKeys().forgetDeviceKeys()

/** Creates a stable provider-runtime error for account lifecycle failures. */
const createAccountClientError = (code: ProviderRuntimeError['code'], message: string): AccountClientError =>
  providerRuntimeError(code, message)

/** Creates or reuses the installation that is current after web approval completes. */
const createSessionCredential = (backendUrl: string, bearer: string, stored: CliAuth | null): SessionCredential => {
  if (stored !== null && apiBaseUrl(stored.backendUrl) === backendUrl) {
    return {
      type: 'session',
      backendUrl,
      bearer,
      deviceId: stored.deviceId,
      userCacheSecret: Uint8Array.from(Buffer.from(stored.userCacheSecret, 'hex')),
    }
  }
  return {
    type: 'session',
    backendUrl,
    bearer,
    deviceId: `cli-${randomUUID()}`,
    userCacheSecret: randomBytes(32),
  }
}

/** Reads a JSON response while treating malformed JSON as no usable body. */
const jsonBodyOrNull = async (response: Response): Promise<unknown | null> => {
  try {
    return (await response.json()) as unknown
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/** Identifies server responses that require a fresh local installation identity. */
const installationConflict = async (
  response: Response,
): Promise<'device-disconnected' | 'device-id-taken' | 'key-proof-required' | null> => {
  const body = await jsonBodyOrNull(response)
  if (!isRecord(body)) return null
  if (response.status === 403 && body.code === 'DEVICE_DISCONNECTED') return 'device-disconnected'
  if (response.status === 409 && body.code === 'DEVICE_ID_TAKEN') return 'device-id-taken'
  if (response.status === 409 && body.code === 'DEVICE_KEY_PROOF_REQUIRED') return 'key-proof-required'
  return null
}

/** Creates a fresh installation identity after a conflicting or revoked response. */
const rotateInstallation = (credential: SessionCredential): SessionCredential => ({
  ...credential,
  deviceId: `cli-${randomUUID()}`,
  userCacheSecret: randomBytes(32),
})

/** Checks whether durable auth already owns the installation being touched. */
const ownsInstallation = (auth: CliAuth | null, credential: SessionCredential): auth is CliAuth =>
  auth !== null &&
  auth.deviceId === credential.deviceId &&
  auth.userCacheSecret === Buffer.from(credential.userCacheSecret).toString('hex') &&
  apiBaseUrl(auth.backendUrl) === apiBaseUrl(credential.backendUrl)

/** Sends one bodyless register/touch request for a session installation. */
const registerSession = async (
  credential: SessionCredential,
  metadata: CliDeviceMetadata,
  request: AccountFetch,
  signal?: AbortSignal,
  bindNonce?: string,
): Promise<Response> => {
  const backendUrl = apiBaseUrl(credential.backendUrl)

  try {
    signal?.throwIfAborted()
    return await abortable(
      request(`${backendUrl}/account/devices/cli`, {
        method: 'PUT',
        headers: backendHeaders({
          Authorization: `Bearer ${credential.bearer}`,
          'X-Device-ID': credential.deviceId,
          'X-Device-Name': metadata.deviceName,
          ...(bindNonce === undefined ? {} : { 'X-Device-Bind-Nonce': bindNonce }),
        }),
        redirect: 'error',
        signal,
      }),
      signal,
    )
  } catch (error) {
    signal?.throwIfAborted()
    throw createAccountClientError('network', toError(error).message)
  }
}

/** Verifies the exact successful registration response before enabling use. */
const isRegisteredResponse = async (response: Response, credential: SessionCredential): Promise<boolean> => {
  if (response.status !== 200) return false
  const body = await jsonBodyOrNull(response)
  return isRecord(body) && body.deviceId === credential.deviceId && body.state === 'registered'
}

/**
 * Registers or touches a session-backed CLI installation before managed use.
 * A conflicting or revoked installation identity is rotated and retried exactly once. A row that holds keys
 * asks a new session to prove it holds them, and that is retried once with the opened nonce.
 * `newSession` marks a login: one that binds without proof drops any stored keys, which belong to another row.
 */
export const ensureRegisteredSession = async (
  credential: SessionCredential,
  metadata: CliDeviceMetadata,
  fetchFn: AccountFetch = fetch as AccountFetch,
  signal?: AbortSignal,
  existingAuth?: CliAuth | null,
  newSession = false,
): Promise<SessionCredential> => {
  apiBaseUrl(credential.backendUrl)
  signal?.throwIfAborted()
  const durableAuth = existingAuth === undefined ? await loadAuthConfig() : existingAuth
  signal?.throwIfAborted()
  // Bun may release an AbortSignal.timeout timer when sequential races briefly have no listener.
  const retainDeadline = (): void => {}
  signal?.addEventListener('abort', retainDeadline, { once: true })

  const ensure = async (
    current: SessionCredential,
    rotated: boolean,
    durableAuth: CliAuth | null,
    bindNonce?: string,
  ): Promise<SessionCredential> => {
    /** Applies one durable state transition only while its expected predecessor is still current. */
    const persistAuth = async (
      expected: AuthStateExpectation,
      auth: CliAuth,
      beforeChange?: () => Promise<void>,
    ): Promise<void> => {
      const changed = await compareAndSetAuthConfig(expected, auth, undefined, beforeChange)
      signal?.throwIfAborted()
      if (changed) return
      throw createAccountClientError(
        'authentication-required',
        'Thunderbolt authentication changed during device registration. Retry the command.',
      )
    }
    const attemptAuth = ownsInstallation(durableAuth, current)
      ? durableAuth
      : toAuth(current, 'authentication-required')
    // Keys of the replaced installation go in the same locked step that replaces its auth.
    if (attemptAuth !== durableAuth) {
      await persistAuth({ kind: 'exact', auth: durableAuth }, attemptAuth, rotated ? forgetDeviceKeys : undefined)
    }
    const expectedAuth = attemptAuth
    signal?.throwIfAborted()

    const response = await registerSession(current, metadata, fetchFn, signal, bindNonce)
    signal?.throwIfAborted()
    await assertSupportedAppVersion(response)

    if (await abortable(isRegisteredResponse(response, current), signal)) {
      signal?.throwIfAborted()
      const dropKeys = newSession && bindNonce === undefined ? forgetDeviceKeys : undefined
      await persistAuth({ kind: 'exact', auth: expectedAuth }, toAuth(current, 'registered'), dropKeys)
      return current
    }

    if (await abortable(isSessionRejection(response), signal)) {
      // A revoked device loses its sessions, so its 401 is told apart by the session probe.
      if (await abortable(isDeviceRevoked(current.backendUrl, current.deviceId, fetchFn), signal)) {
        await forgetRevokedDevice(current.deviceId)
        throw createAccountClientError('device-disconnected', 'the Thunderbolt CLI device was disconnected')
      }
      // A login registering a new bearer must not clear the older one it was about to replace.
      if (expectedAuth.bearer === current.bearer) {
        await persistAuth({ kind: 'exact', auth: expectedAuth }, toAuth(current, 'authentication-required'))
      }
      throw createAccountClientError('authentication-required', 'the stored Thunderbolt session is no longer valid')
    }

    const conflict =
      response.status === 403 || response.status === 409
        ? await abortable(installationConflict(response), signal)
        : null
    if (conflict === 'key-proof-required' && bindNonce === undefined) {
      const identity = { ...current, deviceName: metadata.deviceName }
      const nonce = await abortable(
        createDeviceKeys().answerBindChallenge(createBackendClient(identity, fetchFn, signal)),
        signal,
      ).catch((error: unknown) => {
        signal?.throwIfAborted()
        const status = error instanceof BackendRequestError ? error.status : 500
        throw createAccountClientError(status < 500 ? 'authentication-rejected' : 'network', toError(error).message)
      })
      if (nonce !== null) return ensure(current, rotated, expectedAuth, nonce)
    }
    if (conflict !== null && !(conflict === 'key-proof-required' && bindNonce !== undefined)) {
      if (!rotated) {
        return ensure(rotateInstallation(current), true, expectedAuth)
      }
      await persistAuth({ kind: 'exact', auth: expectedAuth }, toAuth(current, 'authentication-required'))
      if (conflict === 'device-disconnected') {
        throw createAccountClientError('device-disconnected', 'the Thunderbolt CLI device was disconnected')
      }
    }

    const failureMessage = `Thunderbolt CLI device registration failed (${response.status} ${response.statusText})`
    if (response.status >= 500) throw createAccountClientError('network', failureMessage)
    // This attempt stored its installation without a bearer, so after a refusal no usable session is left.
    if (expectedAuth.bearer === null) throw createAccountClientError('authentication-required', failureMessage)
    throw createAccountClientError('authentication-rejected', failureMessage)
  }

  try {
    return await ensure(credential, false, durableAuth)
  } finally {
    signal?.removeEventListener('abort', retainDeadline)
  }
}

/** Binds web login and remote-first logout to one account/storage configuration. */
export const createAccountActions = (dependencies: AccountActionDependencies): AccountActions => {
  const request = dependencies.fetchFn ?? (fetch as AccountFetch)
  return {
    login: (presentation, signal) => {
      const backendUrl = apiBaseUrl(dependencies.backendUrl)
      return performLogin({
        patToken: dependencies.patToken,
        transport: createHttpTransport(authBaseUrl(backendUrl), request),
        clock: systemClock,
        presentation,
        ensureRegistered: async (bearer) => {
          const deadline = AbortSignal.timeout(defaultRegistrationTimeoutMs)
          const registrationSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
          registrationSignal.throwIfAborted()
          const existingAuth = await abortable(loadAuthConfig(), registrationSignal)
          const credential = createSessionCredential(backendUrl, bearer, existingAuth)
          // Keys stay across a login that reuses the device id, where the server asks for proof of them. A new id
          // drops them first, so they are never left under the new sign-in.
          if (credential.deviceId !== existingAuth?.deviceId) await forgetDeviceKeys()
          return ensureRegisteredSession(
            credential,
            dependencies.metadata,
            request,
            registrationSignal,
            existingAuth,
            true,
          )
        },
        createQrBlock: createTerminalQrBlock,
        signal,
      })
    },
    logout: async (presentation, signal) => {
      const result = await performLogout({
        auth: await loadAuthConfig(),
        patToken: dependencies.patToken,
        fetchFn: dependencies.fetchFn,
        loadAuth: loadAuthConfig,
        compareAndSetAuth: compareAndSetAuthConfig,
        presentation,
        signal,
      }).catch(async (error: unknown) => {
        // A confirmed remote logout revoked the session, so its keys go even if local auth could not be cleared.
        if (error instanceof Error && isConfirmedLogoutPersistenceError(error)) await forgetDeviceKeys()
        throw error
      })
      // The session is gone either way, so the keys it approved go with it.
      if (result === 'logged-out' || result === 'authentication-required') await forgetDeviceKeys()
      return result
    },
  }
}
