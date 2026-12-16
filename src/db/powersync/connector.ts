/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { requireEncryptedSyncSupport } from '@/lib/encrypted-sync-support'
import { handleAppVersionUnsupported } from '@/lib/app-version-unsupported'
import {
  captureAuthRequestLifetime,
  getAuthenticatedHeaders,
  getAuthToken,
  getDeviceId,
  isCurrentAuthRequest,
} from '@/lib/auth-token'
import { isSsoMode } from '@/lib/auth-mode'
import { isLocalDataOwnedBy } from '@/lib/local-data-owner'
import { getCachedSession } from '@/lib/session-cache'
import { normalizeBackendUrl } from '@/lib/url-utils'
import type { CommonPowerSyncDatabase, PowerSyncBackendConnector, PowerSyncCredentials } from '@powersync/web'
import { encodeForUpload, hasAccountKey, postKeysSyncMessage } from '@/db/encryption'
import { getAK, getPrimaryKeyId } from '@/crypto'
import { initialKeyId } from '@shared/e2ee-types'
import { decodeBase64Url } from '@shared/base64url'
import { sanitizeErrorForTracking, trackSyncEvent } from './sync-tracker'
import { z } from 'zod'
import { modelConnectionMigrationMetadataPrefix, providerConnectionMigrationMetadata } from './crud-metadata'

/**
 * Dispatched when the backend rejects credentials. The detail.reason discriminates handling:
 * - 410 (account deleted), 409 + DEVICE_ID_TAKEN, 400 + DEVICE_ID_REQUIRED → full reset
 * - 403 + DEVICE_DISCONNECTED → full reset, then the device-revoked screen
 * - 401 (session expired) → open sign-in modal, preserve local data
 * - 403 + ANONYMOUS_SYNC_FORBIDDEN → backend says this session may not sync (e.g. anonymous user);
 *   we disable local sync via setSyncEnabled(false)
 */
export const powersyncCredentialsInvalid = 'powersync_credentials_invalid'

export type CredentialsInvalidReason =
  | 'account_deleted'
  | 'device_revoked'
  | 'device_id_taken'
  | 'device_id_required'
  | 'session_expired'
  | 'sync_not_permitted'

type TokenResponse = {
  token: string
  expiresAt: string
  powerSyncUrl: string
}

type ErrorBody = { code?: string; error?: string }

/**
 * Checks if the response indicates credentials are invalid (account deleted, device revoked, etc.).
 * If so, dispatches powersyncCredentialsInvalid and returns true.
 */
const getCredentialsInvalidReason = (status: number, body: ErrorBody): CredentialsInvalidReason | null => {
  if (status === 410) {
    return 'account_deleted'
  }
  if (status === 403 && body.code === 'DEVICE_DISCONNECTED') {
    return 'device_revoked'
  }
  if (status === 403 && body.code === 'ANONYMOUS_SYNC_FORBIDDEN') {
    return 'sync_not_permitted'
  }
  if (status === 409 && body.code === 'DEVICE_ID_TAKEN') {
    return 'device_id_taken'
  }
  if (status === 400 && body.code === 'DEVICE_ID_REQUIRED') {
    return 'device_id_required'
  }
  if (status === 401) {
    return 'session_expired'
  }
  return null
}

const powerSyncTokenPayloadSchema = z.object({ sub: z.string() })

/**
 * The account a PowerSync token names, or undefined (logged) for a malformed token. The claim is
 * read without verification; the sync service verifies it.
 */
const powerSyncTokenSubject = (token: string): string | undefined => {
  try {
    return powerSyncTokenPayloadSchema.parse(JSON.parse(decodeBase64Url(token.split('.')[1] ?? '') ?? '')).sub
  } catch (error) {
    console.error('[PowerSync] The sync token names no account:', error)
    return undefined
  }
}

let undeliveredCredentialsInvalid: CredentialsInvalidReason | null = null

/**
 * Take the last rejection that no listener has handled yet, clearing it. The listener calls this
 * for every event it handles and once when it mounts: the keyless boot probe starts with the
 * database, so its answer can arrive before the app has mounted anything to listen for it, and
 * a window event is not replayed to a listener added afterwards.
 */
export const takeUndeliveredCredentialsInvalid = (): CredentialsInvalidReason | null => {
  const reason = undeliveredCredentialsInvalid
  undeliveredCredentialsInvalid = null
  return reason
}

export const handleCredentialsInvalidIfNeeded = (status: number, body: ErrorBody): boolean => {
  const reason = getCredentialsInvalidReason(status, body)
  if (reason) {
    // Held until a listener takes it, so the dispatch below cannot be lost to one that has not mounted.
    undeliveredCredentialsInvalid = reason
    window.dispatchEvent(new CustomEvent(powersyncCredentialsInvalid, { detail: { reason } }))
    return true
  }
  return false
}

/**
 * Whether a queued write may create a row but must never overwrite one: a PUT
 * uploaded before this device has ever seen the account's state (GH #1299), or
 * a provider migration insert explicitly marked when it was queued.
 *
 * Scoped to PUT because PowerSync emits PUT from INSERT and PATCH from UPDATE,
 * so a PUT is a row the device invented while a PATCH is a deliberate edit.
 *
 * Full rationale, the safety properties, and the known gaps:
 * docs/internals/architecture/powersync-account-devices.md — "Create-only writes".
 */
export const isCreateOnlyWrite = (
  op: 'PUT' | 'PATCH' | 'DELETE',
  hasSynced: boolean,
  source?: { table: string; metadata?: string },
): boolean =>
  op === 'PUT' &&
  (!hasSynced || (source?.table === 'provider_connections' && source.metadata === providerConnectionMigrationMetadata))

/**
 * PowerSync connector that handles authentication and data upload.
 * - fetchCredentials: Gets JWT tokens from the backend (requires auth)
 * - uploadData: Sends local changes to the backend for persistence (requires auth)
 *
 * `fetchFn` is injectable for tests; defaults to `globalThis.fetch`.
 */
export class ThunderboltConnector implements PowerSyncBackendConnector {
  constructor(
    private backendUrl: string,
    private fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.backendUrl = normalizeBackendUrl(this.backendUrl)
  }

  /** Read auth immediately before a request: signing out can happen during async encryption work. */
  private getRequestAuth(): {
    headers: Record<string, string>
    credentials: RequestCredentials | undefined
    isCurrent: () => boolean
  } {
    const headers = getAuthenticatedHeaders()
    const ssoMode = isSsoMode()
    if (!headers.Authorization && !ssoMode) {
      throw new Error('Not signed in — deferring sync')
    }
    return { headers, credentials: ssoMode ? 'include' : undefined, isCurrent: captureAuthRequestLifetime() }
  }

  /**
   * Fetch credentials (JWT token) from the backend.
   * Returns null if unable to get credentials (e.g., not authenticated or PowerSync not configured).
   */
  async fetchCredentials(): Promise<PowerSyncCredentials | null> {
    const hadToken = Boolean(getAuthToken())
    const ssoMode = isSsoMode()
    const startedAt = performance.now()
    try {
      if (!hadToken && !ssoMode) {
        return null
      }

      const auth = this.getRequestAuth()
      if (!(await this.canDecryptAccountData())) {
        console.info('[PowerSync] Encryption keys not on this device yet — deferring sync')
        trackSyncEvent('sync_credentials_error', { error_code: 'KEYRING_MISSING', had_token: hadToken })
        return null
      }

      if (!isCurrentSyncRequest(auth)) {
        return null
      }
      const tokenRequestStartedAt = performance.now()
      const response = await this.fetchFn(`${this.backendUrl}/powersync/token`, auth)
      console.info(`[PowerSync] /powersync/token: ${Math.round(performance.now() - tokenRequestStartedAt)}ms`)

      if (!response.ok) {
        const status = response.status
        let body: ErrorBody = {}
        try {
          body = (await response.json()) as ErrorBody
        } catch {
          // ignore
        }
        if (!isCurrentSyncRequest(auth)) {
          return null
        }
        handleCredentialsInvalidIfNeeded(status, body)
        handleAppVersionUnsupported(status, body)
        // 401 surfaces as session_expired (modal opens) and DEVICE_NOT_TRUSTED is expected during setup,
        // so we don't pollute the console with those. ANONYMOUS_SYNC_FORBIDDEN is also quieted: the
        // listener immediately disables sync in response, so further requests don't happen — the log
        // would be the single transition event, which is fine to suppress. 503 is also quieted in
        // dev (fires repeatedly when POWERSYNC_URL is unset and is surfaced via doctor checks), but
        // in production a 503 is a real outage signal operators need to see.
        const isQuietStatus =
          status === 401 ||
          body.code === 'DEVICE_NOT_TRUSTED' ||
          // Expected on the launch right after a re-authentication: the session
          // is not yet bound to this device (THU-873). `ensureSessionBound`
          // fixes it within the same boot and PowerSync retries, so this is a
          // transient defer, not an error. Deliberately absent from
          // `getCredentialsInvalidReason` so it never trips a device reset.
          body.code === 'DEVICE_NOT_BOUND' ||
          body.code === 'ANONYMOUS_SYNC_FORBIDDEN' ||
          (status === 503 && import.meta.env.DEV)
        if (!isQuietStatus) {
          console.error('Failed to fetch PowerSync credentials:', status, body)
        }
        trackSyncEvent('sync_credentials_error', {
          status,
          error_code: body.code,
          had_token: hadToken,
        })
        return null
      }

      const data: TokenResponse = (await response.json()) as TokenResponse
      if (!isCurrentSyncRequest(auth)) {
        return null
      }
      // The local database, its queued uploads included, syncs only as the account that owns it.
      if (!isLocalDataOwnedBy(powerSyncTokenSubject(data.token))) {
        console.warn('[PowerSync] Not syncing: the local database is not open for the account the credentials name')
        return null
      }
      const expiresAt = new Date(data.expiresAt)
      trackSyncEvent('sync_credentials_fetch', {
        expires_in_ms: expiresAt.getTime() - Date.now(),
      })
      return {
        endpoint: data.powerSyncUrl,
        token: data.token,
        expiresAt,
      }
    } catch (error) {
      console.error('Error fetching PowerSync credentials:', error)
      trackSyncEvent('sync_credentials_error', { had_token: hadToken, error: sanitizeErrorForTracking(error) })
      return null
    } finally {
      console.info(`[PowerSync] fetchCredentials: ${Math.round(performance.now() - startedAt)}ms`)
    }
  }

  /**
   * Whether this device can read what the account's sync stream will deliver.
   *
   * The download counterpart to {@link ensureUploadEncryptionReady}. Decode runs
   * in the SharedWorker and its result is PERSISTED into local SQLite, so when a
   * keyless device receives encrypted rows the codec's pre-unlock passthrough
   * stores raw `__enc:…` strings as if they were values: the UI renders
   * ciphertext, and writing such a row back re-encrypts the ciphertext. There is
   * no way to defer a single value once the row is in the stream — so the fix is
   * to not open the stream at all until the keyring is present.
   *
   * Local key material is the only authority. The server's answer about whether
   * the account has E2EE is not consulted: E2EE is always on, a device that holds
   * no AK has nothing to read the stream with, and a server that says "not set
   * up" (`GET /encryption/canary` 404) is exactly the party that can lie about it. The same rule (`hasAccountKey`) the connect and the sync switches use; it is
   * deliberately weaker than `needsSyncSetupWizard`, which also wants a wrapped DEK.
   *
   * Returning null credentials is the established "not ready, keep retrying"
   * channel here (the same one `DEVICE_NOT_TRUSTED` uses during setup), so a
   * connector that is already live picks the keys up on PowerSync's own retry.
   * A device that is keyless at connect time never builds a connector
   * (`PowerSyncDatabaseImpl.connectToSyncNow` refuses first); it reconnects when
   * keys land, through `resumeSync` in the tab that stored them and the keys-sync
   * listener in every other tab.
   *
   * An AK on this device is enough: a missing individual DEK is the codec's
   * key-request/self-heal case, not a reason to withhold the stream.
   */
  private async canDecryptAccountData(): Promise<boolean> {
    if (await hasAccountKey()) {
      requireEncryptedSyncSupport()
      return true
    }
    // Keyless with a live connector: the AK vanished after connect (keys wiped in another
    // context, an evicted key store). The stream stays closed whatever the probe says. It still
    // runs, because on this path it is the only request the sync layer makes, so it is the only
    // way an expired session or a revoked device surfaces (see `probeAccountEncryption`).
    const account = await this.probeAccountEncryption()
    if (account.status === 'set-up') {
      requireEncryptedSyncSupport()
    }
    return false
  }

  /**
   * Surface an auth failure for a device that is keyless at connect time, which
   * `PowerSyncDatabaseImpl.connectToSyncNow` refuses before any connector reaches
   * PowerSync. Runs the canary probe once and discards its answer about the
   * account: only a rejection matters here. In cookie mode no other request reports
   * a 401 (`src/lib/http.ts` reports bearer 401s only), so without this an expired
   * session would never prompt re-authentication on that device. A signed-out
   * device has no session to surface, so it skips the request, as `fetchCredentials` does.
   */
  async surfaceKeylessAuthFailure(): Promise<void> {
    if (!getAuthToken() && !isSsoMode()) {
      return
    }
    await this.probeAccountEncryption()
  }

  /**
   * Ask the server whether the ACCOUNT has E2EE set up, for a device that holds no AK.
   * `GET /encryption/canary` answers 200 with the metadata. Anything else, a 404
   * ("Encryption not set up") included, is `unconfirmed`: a server-supplied "no E2EE"
   * is never proof of anything, so nothing here may open the stream or an
   * upload — the result only decides whether to raise the unsupported-browser error.
   *
   * A rejection is fed to {@link handleCredentialsInvalidIfNeeded}, which is the only
   * place an auth failure on this path can surface. The keyless gate short-circuits
   * before `/powersync/token`, so on a keyless device the canary is the *only* request
   * the sync layer makes, whether the device lost its AK while connected
   * ({@link canDecryptAccountData}) or was keyless at connect time
   * ({@link surfaceKeylessAuthFailure}): without this, a 401 (expired session, or a revoked device
   * whose session was dropped — the canary route is `auth: true` and has no device
   * check of its own) would read as a bare `unconfirmed`, the stream would be withheld,
   * and the device would retry a dead session forever with no sign-in modal. An
   * uncoded 403 still dispatches nothing, because `getCredentialsInvalidReason` reads
   * a bare 403 as "not proof of anything".
   */
  private async probeAccountEncryption(): Promise<{ status: 'set-up' | 'unconfirmed' }> {
    const auth = this.getRequestAuth()
    try {
      const response = await this.fetchFn(`${this.backendUrl}/encryption/canary`, auth)
      if (!isCurrentSyncRequest(auth)) {
        return { status: 'unconfirmed' }
      }
      if (response.ok) {
        // The body (incl. `primary_key_id`) is DELIBERATELY not read: a served
        // pointer is advisory only — the AK envelope is its trusted source
        // (THU-890). Only the account's set-up-ness is consumed here.
        return { status: 'set-up' }
      }
      const body = (await response.json().catch(() => ({}))) as ErrorBody
      if (isCurrentSyncRequest(auth)) {
        handleCredentialsInvalidIfNeeded(response.status, body)
      }
      return { status: 'unconfirmed' }
    } catch {
      return { status: 'unconfirmed' }
    }
  }

  /**
   * Guarantee this batch can be encrypted before `encodeForUpload` touches it.
   *
   * Encryption happens at upload time, so a CRUD op sits in `ps_crud` as
   * plaintext until it flushes. `codec.encode` fails OPEN when no primary key_id
   * resolves (`encodeWithoutKeys`) — a leftover from before E2EE was mandatory. So
   * a device that holds no keys must not reach it: the queue would flush as
   * plaintext the moment sync connects, before the setup wizard runs. That is how a
   * stale client's backlog leaks after an upgrade, and how a forged
   * `GET /encryption/canary` 404 would leak a keyless device's queue.
   *
   * The codec cannot make this call itself — it also runs in the SharedWorker,
   * which has no auth token — so the connector decides from LOCAL key material and
   * THROWS rather than letting a batch through unencrypted. The server is not
   * consulted: it is the party that can lie. Throwing skips `transaction.complete()`,
   * so PowerSync simply retries: the writes wait, intact, until the keyring lands.
   *
   * A stored primary key_id means setup completed and `codec.encode` enforces
   * its own fail-closed rule.
   */
  private async ensureUploadEncryptionReady(): Promise<void> {
    if ((await getPrimaryKeyId()) !== null) {
      requireEncryptedSyncSupport()
      return
    }
    if (!(await getAK())) {
      throw new Error('This device holds no access key — deferring upload instead of risking plaintext')
    }
    requireEncryptedSyncSupport()
    // AK present, pointer missing. This used to adopt `metadata.primary_key_id`
    // — which made it the second place a SERVED pointer became durable local
    // state, and the door a grammar-valid rollback walked through (THU-890:
    // `"0"` served after a revocation moved the primary to `"1"` sealed new
    // writes under the DEK the revoked device copied). The pointer's only
    // trusted source is now the AK envelope, so: nudge the main-thread
    // responder to re-adopt (its `stageKeyring` escalates to a witness-gated
    // envelope adoption when the pointer is missing) and DEFER this batch —
    // PowerSync retries it once the pointer lands.
    this.requestPointerAdoption()
    throw new Error('No verified primary key_id on this device yet — deferring upload until the envelope is adopted')
  }

  /**
   * Ask the main-thread key-request responder to restore the missing pointer.
   * Reuses the codec's keys-sync channel: `unknown-key` for DEK "0" routes to
   * `stageKeyring`, which adopts this device's envelope (the pointer's trusted
   * source) whenever the local pointer is null. Fire-and-forget — the responder
   * has its own cooldown, and absence of BroadcastChannel (tests, exotic
   * runtimes) must not turn a defer into a crash.
   */
  private requestPointerAdoption(): void {
    postKeysSyncMessage({ type: 'key-request', keyId: initialKeyId, reason: 'unknown-key' })
  }

  /**
   * Upload local changes to the backend.
   * This is called by PowerSync when there are pending changes in the upload queue.
   */
  async uploadData(database: CommonPowerSyncDatabase): Promise<void> {
    // PowerSync uploads on connect, before any credentials check. This reads the account from the
    // cached session while the request carries the current token or cookie, so the two can briefly
    // disagree. The server refuses a queue sent from a device the session is not bound to
    // (`DEVICE_NOT_BOUND`). This check only holds the queue back once another tab signs in another account.
    if (!isLocalDataOwnedBy(getCachedSession()?.user?.id)) {
      throw new Error('Local data belongs to another account — deferring upload')
    }
    const auth = this.getRequestAuth()
    // Get the next batch of changes from the upload queue
    const transaction = await database.getNextCrudTransaction()

    if (!transaction) {
      return // No changes to upload
    }

    // `currentStatus` is always present; only `hasSynced` is optional.
    const hasSynced = database.currentStatus.hasSynced ?? false

    try {
      // Inside the try so a refusal is tracked and, crucially, leaves the
      // transaction uncompleted for PowerSync to retry.
      await this.ensureUploadEncryptionReady()

      // Convert CRUD operations to our API format (encrypt encrypted columns)
      const operations = await Promise.all(
        transaction.crud.map((op) => {
          const opName = op.op.toUpperCase() as 'PUT' | 'PATCH' | 'DELETE'
          const migrationProvider =
            opName === 'PATCH' &&
            op.table === 'models' &&
            op.metadata?.startsWith(modelConnectionMigrationMetadataPrefix)
              ? op.metadata.slice(modelConnectionMigrationMetadataPrefix.length)
              : undefined
          return encodeForUpload({
            op: opName,
            type: op.table,
            id: op.id,
            data: op.opData,
            // Migration metadata belongs to the queued operation, so retries remain
            // create-only even if this device completed a sync before uploading it.
            // Ordinary writes after first sync retain their existing semantics.
            //
            // Operational trap, kept here rather than in the doc: deploy the
            // backend before this client. Elysia drops body fields it does not
            // declare, so an older backend silently ignores the flag.
            ...(isCreateOnlyWrite(opName, hasSynced, op) && { ifAbsent: true }),
            ...(migrationProvider && { ifProviderConnectionUnset: { provider: migrationProvider } }),
          })
        }),
      )

      console.info(`Uploading ${operations.length} operations to backend`)

      if (!isCurrentSyncRequest(auth)) {
        throw new Error('Session changed while preparing sync upload')
      }
      const response = await this.fetchFn(`${this.backendUrl}/powersync/upload`, {
        ...auth,
        method: 'PUT',
        headers: { ...auth.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operations }),
      })

      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as ErrorBody
        if (isCurrentSyncRequest(auth)) {
          handleCredentialsInvalidIfNeeded(response.status, body)
          handleAppVersionUnsupported(response.status, body)
        }
        throw new Error(`Upload failed: ${response.status} ${JSON.stringify(body)}`)
      }

      if (!isCurrentSyncRequest(auth)) {
        throw new Error('Session changed during sync upload')
      }
      await transaction.complete()
      console.info('PowerSync upload completed successfully')
      trackSyncEvent('sync_upload', { operation_count: operations.length })
    } catch (error) {
      console.error('PowerSync upload failed:', error)
      trackSyncEvent('sync_upload_error', {
        error: sanitizeErrorForTracking(error),
        operation_count: transaction.crud.length,
      })
      // Don't call complete() - PowerSync will retry the upload
      throw error
    }
  }
}

/** Reject completions for a session or device that was replaced while the request was pending. */
const isCurrentSyncRequest = (auth: { headers: Record<string, string>; isCurrent: () => boolean }): boolean =>
  auth.isCurrent() && isCurrentAuthRequest(new Headers(auth.headers)) && auth.headers['X-Device-ID'] === getDeviceId()
