/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AbstractPowerSyncDatabase, PowerSyncBackendConnector, PowerSyncCredentials } from '@powersync/node'
import type { EncryptionCodec, KeyId } from '../../../shared/e2ee-types.ts'
import { toUploadOperations } from '../../../shared/sync/encryption/upload-encoder.ts'
import type { AccountFetch, SessionCredential } from '../provider-runtime/types.ts'
import { AppVersionUnsupportedError } from '../update/version-gate.ts'
import { BackendRequestError, createBackendClient, type BackendClient } from './encryption-client.ts'
import { isDeviceRevoked, isRevokedRefusal } from './revocation.ts'

type TokenResponse = { token: string; expiresAt: string; powerSyncUrl: string }

/** The backend codes that mean this session may not sync right now, without the device being revoked. */
const deniedCodes = new Set(['DEVICE_NOT_TRUSTED', 'DEVICE_NOT_BOUND'])

export type SyncConnectorDeps = {
  readonly session: Pick<SessionCredential, 'backendUrl' | 'bearer' | 'deviceId'>
  readonly deviceName: string
  readonly fetchFn: AccountFetch
  readonly codec: EncryptionCodec
  /** Whether this CLI holds the account key. Without it no sync credentials are issued. */
  readonly hasStagedAK: () => Promise<boolean>
  readonly getPrimaryKeyId: () => Promise<KeyId | null>
  /** One attempt to fetch the keyring and adopt the primary key id. */
  readonly stageKeyring: () => Promise<void>
  /** The backend says this CLI was revoked: wipe and leave. The connector throws once it has run. */
  readonly onRevoked: () => Promise<void>
  /** Sync cannot continue until the user acts (not approved, signed out, CLI too old): stop syncing and say why. */
  readonly onPaused: (reason: string) => void
}

const deniedReason = 'this CLI is not approved for encrypted sync right now. Run /sync on to approve it again.'
const signInReason = 'the sign-in was rejected. Run /login, then /sync on.'

/**
 * Acts on a backend refusal that ends or pauses sync, then rethrows so PowerSync does not treat the call as done.
 * A 401 counts as a revocation only when the session probe names the device revoked.
 */
const handleRefusal = async (deps: SyncConnectorDeps, error: unknown): Promise<never> => {
  if (error instanceof AppVersionUnsupportedError) deps.onPaused(error.message)
  else if (isRevokedRefusal(error)) await deps.onRevoked()
  else if (error instanceof BackendRequestError && error.status === 401) {
    if (await isDeviceRevoked(deps.session.backendUrl, deps.session.deviceId, deps.fetchFn)) await deps.onRevoked()
    else deps.onPaused(signInReason)
  } else if (error instanceof BackendRequestError && error.status === 403 && deniedCodes.has(error.code ?? '')) {
    deps.onPaused(deniedReason)
  }
  throw error
}

/**
 * The CLI's PowerSync connector: a Bearer-authenticated token fetch, and an upload that encrypts the mapped columns
 * with the shared encoder. Both fail closed without the keys, so ciphertext is never downloaded unreadable and
 * plaintext is never uploaded.
 */
export const createSyncConnector = (deps: SyncConnectorDeps): PowerSyncBackendConnector => {
  const http: BackendClient = createBackendClient({ ...deps.session, deviceName: deps.deviceName }, deps.fetchFn)

  const ensureUploadReady = async (): Promise<void> => {
    if ((await deps.getPrimaryKeyId()) !== null) return
    await deps.stageKeyring()
    if ((await deps.getPrimaryKeyId()) === null) {
      throw new Error('No primary key id on this CLI yet; deferring the upload instead of risking plaintext')
    }
  }

  return {
    async fetchCredentials(): Promise<PowerSyncCredentials | null> {
      if (!(await deps.hasStagedAK())) return null
      try {
        const data = await http.get<TokenResponse>('powersync/token')
        return { endpoint: data.powerSyncUrl, token: data.token, expiresAt: new Date(data.expiresAt) }
      } catch (error) {
        return handleRefusal(deps, error)
      }
    },

    async uploadData(database: AbstractPowerSyncDatabase): Promise<void> {
      const transaction = await database.getNextCrudTransaction()
      if (!transaction) return
      try {
        await ensureUploadReady()
        const operations = await toUploadOperations(
          transaction.crud,
          database.currentStatus.hasSynced ?? false,
          deps.codec,
        )
        await http.put('powersync/upload', { operations })
      } catch (error) {
        return handleRefusal(deps, error)
      }
      await transaction.complete()
    },
  }
}
