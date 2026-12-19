/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { decrypt, encrypt, getAK, getDEK, getPrimaryKeyId, unwrapDEK } from '@/crypto'
import {
  encodeAAD,
  isMintableKeyId,
  legacyKeyId,
  type EncryptionCodec,
  type EncryptionContext,
  type KeyId,
} from '@shared/e2ee-types'
import { encPrefix, formatWireValue, isEncryptedValue, isV2EncryptedValue, parseWireValue } from './wire-format'

export type { EncryptionCodec, EncryptionContext }

// =============================================================================
// Keyring cache — lazy-loaded from IndexedDB (AK + wrapped DEKs staged by the
// main thread), invalidated over BroadcastChannel. Works in both the main
// thread and the SharedWorker (both have IndexedDB; the worker has no auth
// token, so it can only read what the main thread staged — see plan §3).
//
// Replaces the v1 single-CK cache with a key_id-indexed keyring cache plus a
// primary-key pointer, so v2's dual-read can resolve any DEK version (incl. the
// reserved read-only "v1" slot) by its wire key_id.
// =============================================================================

let cachedAK: CryptoKey | null = null
let cachedPrimaryKeyId: KeyId | null = null
const dekCache = new Map<KeyId, CryptoKey>()
let e2eeSetupComplete = false

/** Channel name shared by every codec instance and the main-thread key responder (D2). */
export const keysSyncChannelName = 'thunderbolt-keys-sync'

export type KeyRequestReason = 'unknown-key' | 'unwrap-failed'

/**
 * Message contract on the `thunderbolt-keys-sync` BroadcastChannel (v2 rename of
 * the v1 `thunderbolt-ck-invalidation` channel):
 * - `invalidate` — drop the staged DEK + AK caches (re-read IndexedDB on next
 *   use); the primary-key pointer is kept.
 * - `reset` — drop ALL caches (incl. the primary pointer) AND clear the
 *   e2ee-setup-complete flag (sign-out / account switch).
 * - `key-request` — posted BY the codec when decode hits a key_id with no
 *   staged wrapped DEK (`unknown-key`) or one that fails to unwrap under the
 *   current AK (`unwrap-failed`, the post-revocation AK-refresh case). Answered
 *   by the main thread (D2), which fetches + stages the key.
 * - `key-staged` — posted by the main thread after staging a wrapped DEK; the
 *   codec drops that key_id's cache entry and retries.
 * - `ak-refreshed` — posted by the main thread after refreshing the AK; the
 *   codec drops the AK + all DEK caches and retries.
 * - `primary-adopted` — posted by the main thread after an adopted AK envelope
 *   moved the primary pointer (`applyKeyring` with an adopted pointer). Drops
 *   ALL caches including the primary pointer: the sticky pointer that
 *   `invalidate` deliberately keeps is exactly what would leave a warmed
 *   surviving device encoding under the pre-rotation primary after a
 *   revocation. The setup flag is untouched — adoption is not sign-out.
 * - `primary-dropped` — posted by the main thread right after it stored a new
 *   AK and its sealed pointer, BEFORE the DEKs wrapped under that AK are staged.
 *   Drops ALL caches including the pointer, so a warmed encoder stops using the
 *   old primary, but leaves pending key requests waiting: the keys they wait for
 *   are not staged yet, and the staging that follows answers them.
 */
export type KeysSyncMessage =
  | { type: 'invalidate' }
  | { type: 'reset' }
  | { type: 'key-request'; keyId: KeyId; reason: KeyRequestReason }
  | { type: 'key-staged'; keyId: KeyId }
  | { type: 'ak-refreshed' }
  | { type: 'primary-adopted' }
  | { type: 'primary-dropped' }

export type KeysSyncChannel = {
  postMessage: (message: KeysSyncMessage) => void
  onMessage: (listener: (message: KeysSyncMessage) => void) => void
}

/** A keys-sync channel plus the handle needed to close its underlying BroadcastChannel. */
export type OwnedKeysSyncChannel = { channel: KeysSyncChannel; close: () => void }

/**
 * Whether a keys-sync message means key material may just have landed in IndexedDB. The
 * main-thread paths that finish storing an AK or DEKs post one of these
 * (`invalidateKeyringCache`, `invalidateAdoptedKeyring`, the AK refresh), so another context
 * uses it as its cue to re-check a keyless state (a keyless tab never connects).
 *
 * Only a completed store announces. `publishAK` saves the AK and posts `primary-dropped`, which
 * does not count, and a failure before the announcing step leaves the keys unannounced. A keyless
 * tab therefore also re-checks when it becomes visible (`PowerSyncDatabaseImpl.startKeyringListener`).
 */
export const announcesStoredKeys = (message: KeysSyncMessage): boolean =>
  message.type === 'invalidate' || message.type === 'primary-adopted' || message.type === 'ak-refreshed'

/**
 * The single owner of `new BroadcastChannel(keysSyncChannelName)`. Everything
 * that talks on the keys-sync channel goes through here or
 * {@link postKeysSyncMessage}, so the channel name and the
 * `typeof BroadcastChannel === 'undefined'` guard (tests, exotic runtimes) are
 * stated once rather than re-derived per call site.
 */
export const createBroadcastKeysSyncChannel = (): OwnedKeysSyncChannel | null => {
  if (typeof BroadcastChannel === 'undefined') {
    return null
  }
  const broadcast = new BroadcastChannel(keysSyncChannelName)
  return {
    channel: {
      postMessage: (message) => broadcast.postMessage(message),
      onMessage: (listener) =>
        broadcast.addEventListener('message', (event: MessageEvent<KeysSyncMessage>) => listener(event.data)),
    },
    close: () => broadcast.close(),
  }
}

/**
 * Post one message and close. For fire-and-forget senders that never listen —
 * holding an open channel for a single post would leak a listener-less handle.
 */
export const postKeysSyncMessage = (message: KeysSyncMessage): void => {
  const owned = createBroadcastKeysSyncChannel()
  if (!owned) {
    return
  }
  owned.channel.postMessage(message)
  owned.close()
}

/** Drop the keyring caches (AK + staged DEKs) but KEEP the primary-key pointer. */
const dropKeyringCaches = () => {
  cachedAK = null
  dekCache.clear()
}

/** Full clear including the primary-key pointer (sign-out / account switch). */
const dropAllCaches = () => {
  cachedAK = null
  cachedPrimaryKeyId = null
  dekCache.clear()
}

// =============================================================================
// Pending key requests — coalesced per key_id so parallel buckets decoding the
// same unknown key fire a single request (plan §3 "stall then self-heal").
// =============================================================================

const keyRequestTimeoutMs = 10_000

type PendingKeyRequest = {
  promise: Promise<void>
  settle: () => void
}

const pendingKeyRequests = new Map<KeyId, PendingKeyRequest>()

const settleAllPendingRequests = () => {
  for (const pending of [...pendingKeyRequests.values()]) {
    pending.settle()
  }
}

/**
 * Post a `key-request` and wait until the main thread stages the key
 * (`key-staged` / `ak-refreshed`) or the timeout elapses. Concurrent waits for
 * the same key_id share one request.
 */
const requestKeyAndWait = (keyId: KeyId, reason: KeyRequestReason): Promise<void> => {
  const existing = pendingKeyRequests.get(keyId)
  if (existing) {
    return existing.promise
  }
  const { promise, resolve } = Promise.withResolvers<void>()
  const pending: PendingKeyRequest = {
    promise,
    settle: () => {
      clearTimeout(timeoutId)
      pendingKeyRequests.delete(keyId)
      resolve()
    },
  }
  const timeoutId = setTimeout(pending.settle, keyRequestTimeoutMs)
  pendingKeyRequests.set(keyId, pending)
  channel?.postMessage({ type: 'key-request', keyId, reason })
  return promise
}

const handleKeysSyncMessage = (message: KeysSyncMessage) => {
  switch (message.type) {
    case 'invalidate':
      dropKeyringCaches()
      break
    case 'reset':
      dropAllCaches()
      e2eeSetupComplete = false
      settleAllPendingRequests()
      break
    case 'key-staged':
      dekCache.delete(message.keyId)
      pendingKeyRequests.get(message.keyId)?.settle()
      break
    case 'ak-refreshed':
      dropKeyringCaches()
      settleAllPendingRequests()
      break
    case 'primary-adopted':
      dropAllCaches()
      settleAllPendingRequests()
      break
    case 'primary-dropped':
      dropAllCaches()
      break
    // 'key-request' is answered by the main thread (D2), not by codecs.
  }
}

// Eager listen from import time so a codec receives cross-context invalidations
// (reset/invalidate/key-staged/ak-refreshed) even if it never encodes/decodes.
let ownedRealChannel = createBroadcastKeysSyncChannel()
let channel: KeysSyncChannel | null = ownedRealChannel?.channel ?? null
channel?.onMessage(handleKeysSyncMessage)

/**
 * Test seam: replace the BroadcastChannel-backed keys-sync channel so tests can
 * observe posted messages and inject incoming ones. Closes the module-load real
 * BroadcastChannel (or any previously-owned one) so importing the codec never
 * leaves a live channel open across tests.
 * @internal
 */
export const setKeysSyncChannelForTesting = (next: KeysSyncChannel | null) => {
  ownedRealChannel?.close()
  ownedRealChannel = null
  channel = next
  channel?.onMessage(handleKeysSyncMessage)
}

/**
 * Drop the staged DEK + AK caches (keeping the primary pointer) and broadcast to
 * other contexts (SharedWorker, other tabs). FROZEN name — Track E imports this.
 */
export const invalidateKeyringCache = () => {
  dropKeyringCaches()
  channel?.postMessage({ type: 'invalidate' })
}

/**
 * Adoption invalidation: a verified AK envelope just moved the primary pointer,
 * so the sticky in-memory pointer (`invalidate` keeps it on purpose, to stop a
 * lying server steering a warmed device onto another key) is now stale in EVERY
 * context. Without this, a warmed surviving device keeps encoding under the
 * pre-rotation primary — the DEK the revoked device retains — for the rest of
 * its session. Drops all caches including the pointer (the next encode re-reads
 * it from IndexedDB, which only trusted code writes, so this opens no steering
 * surface), settles pending key requests (the adoption staged fresh keys), and
 * broadcasts. Unlike `resetCodecState` it leaves the e2ee-setup-complete flag
 * alone: that flag is a fail-closed latch, and adoption is not sign-out.
 */
export const invalidateAdoptedKeyring = () => {
  dropAllCaches()
  settleAllPendingRequests()
  channel?.postMessage({ type: 'primary-adopted' })
}

/**
 * Drop every cache, the primary pointer included, in every context, without
 * settling pending key requests. For the moment a new AK and its pointer are
 * stored but the DEKs wrapped under it are not staged yet: a warmed encoder
 * must stop using the old primary, and a decode waiting on a key must keep
 * waiting, because a retry now would find no key and return the raw ciphertext.
 */
export const dropCachedPrimary = () => {
  dropAllCaches()
  channel?.postMessage({ type: 'primary-dropped' })
}

/**
 * Full reset for sign-out / account switch: drops every cache (incl. the primary
 * pointer), clears the setup flag, settles pending requests, and broadcasts.
 * FROZEN name — Track E imports this.
 */
export const resetCodecState = () => {
  dropAllCaches()
  e2eeSetupComplete = false
  settleAllPendingRequests()
  channel?.postMessage({ type: 'reset' })
}

// =============================================================================
// DEK resolution
// =============================================================================

const getCachedAK = async (): Promise<CryptoKey | null> => {
  if (!cachedAK) {
    cachedAK = await getAK()
  }
  return cachedAK
}

/**
 * Whether this device holds a staged Account Key — the client-local fact that
 * arms the download-side plaintext quarantine (THU-874). Deliberately NOT the
 * server-supplied `scheme_version`: a gate the server can switch off by lying
 * about the account is no gate (the config-flag-downgrade shape). Errors read
 * as "no key", which is the legacy fail-open default rather than a sync outage.
 * A keyless device never reaches it while syncing: the connect refuses before
 * any stream opens, so no row is downloaded for the quarantine to inspect.
 */
export const hasStagedAK = async (): Promise<boolean> => {
  try {
    return (await getCachedAK()) != null
  } catch {
    return false
  }
}

type DekResolution = { dek: CryptoKey } | { failure: 'no-keys' | KeyRequestReason }

const resolveDEK = async (keyId: KeyId): Promise<DekResolution> => {
  const cached = dekCache.get(keyId)
  if (cached) {
    return { dek: cached }
  }
  const ak = await getCachedAK()
  if (!ak) {
    return { failure: 'no-keys' }
  }
  const wrapped = await getDEK(keyId)
  if (!wrapped) {
    return { failure: 'unknown-key' }
  }
  try {
    const dek = await unwrapDEK(wrapped, ak, keyId)
    dekCache.set(keyId, dek)
    e2eeSetupComplete = true
    return { dek }
  } catch {
    return { failure: 'unwrap-failed' }
  }
}

/**
 * Resolve a DEK, and on unknown-key / unwrap-failed signal the main thread
 * (plan §3) and retry once after the key lands (or the timeout elapses).
 */
const resolveDEKWithRetry = async (keyId: KeyId): Promise<DekResolution> => {
  const first = await resolveDEK(keyId)
  if ('dek' in first || first.failure === 'no-keys') {
    return first
  }
  await requestKeyAndWait(keyId, first.failure)
  if (first.failure === 'unwrap-failed') {
    // Post-revocation the DEK is re-wrapped under a NEW AK — re-read it too.
    cachedAK = null
  }
  return resolveDEK(keyId)
}

const resolvePrimaryKeyId = async (): Promise<KeyId | null> => {
  if (cachedPrimaryKeyId) {
    return cachedPrimaryKeyId
  }
  const stored = await getPrimaryKeyId()
  if (stored && !isMintableKeyId(stored)) {
    // `storePrimaryKeyId` refuses these, so a non-mintable pointer means local
    // state written AROUND that API — an in-origin script (A6), or a device
    // poisoned before THU-876 shipped. Enforcing it HERE, at the point of use,
    // is what stops a transient compromise from becoming a permanent steer onto
    // the decrypt-only `"v1"` slot. Fail closed rather than falling through to
    // the null return below: a detected tamper is not the same condition as
    // "no pointer yet", and must surface as its own loud error.
    throw new Error(`Refusing to encrypt under a non-mintable primary key_id: '${stored}'`)
  }
  if (stored) {
    cachedPrimaryKeyId = stored
    return stored
  }
  // NO fallback to DEK "0" when the pointer is absent (THU-890). The pointer's
  // only trusted source is a device's adopted AK envelope, so "no pointer"
  // means "no verified envelope yet" — and silently sealing under "0" here was
  // a downgrade primitive: any state that suppressed the pointer steered new
  // writes back into the very DEK a revoked device copied. Returning null lets
  // `encode` fail closed (loud, retryable — the connector defers the batch and
  // nudges an envelope adoption).
  return null
}

/**
 * Fail-open before setup, fail-closed after: plaintext may pass through only
 * when this device holds no key material at all. That is the legacy default,
 * not a state a syncing device is in: the connect and upload gates
 * (`PowerSyncDatabaseImpl.connectToSyncNow`, `ensureUploadEncryptionReady`)
 * refuse a keyless device before any row is encoded.
 */
const encodeWithoutKeys = async (plaintext: string): Promise<string> => {
  // Fail closed if E2EE setup has completed at any point. The in-memory flag
  // catches the current session; a PERSISTED AK catches a fresh worker/reload
  // where a primary key_id is not yet resolvable (e.g. a follower still
  // provisioning) — never let an already-encrypted account upload plaintext.
  if (e2eeSetupComplete || (await getAK()) != null) {
    throw new Error('Encryption keys unavailable after E2EE setup — refusing to upload plaintext')
  }
  return plaintext
}

/**
 * Decode a legacy v1 value (`__enc:<iv>:<ct>`) via the reserved read-only "v1"
 * DEK slot, with NO AAD (matching how v1 wrote it). The slot rides the staged
 * keyring; if it is not staged yet, resolution self-heals over the key-request
 * channel (plan §2.5 migration interaction).
 */
const decodeLegacyV1 = async (encoded: string): Promise<string> => {
  const payload = encoded.slice(encPrefix.length)
  const separatorIdx = payload.indexOf(':')
  if (separatorIdx === -1) {
    return encoded
  }
  const iv = payload.slice(0, separatorIdx)
  const ciphertext = payload.slice(separatorIdx + 1)
  const resolution = await resolveDEKWithRetry(legacyKeyId)
  if ('failure' in resolution) {
    return encoded
  }
  try {
    return await decrypt({ iv, ciphertext }, resolution.dek)
  } catch (err) {
    console.warn('[codec] Legacy v1 decryption failed, returning raw value:', err)
    return encoded
  }
}

// =============================================================================
// AES-GCM codec — __enc:v2:<key_id>:<iv-b64>:<ct-b64>, AAD-bound (THU-426), with
// dual-read of legacy v1 values via the "v1" slot (plan §2.3).
// =============================================================================

export const codec: EncryptionCodec = {
  async encode(plaintext: string, ctx?: EncryptionContext): Promise<string> {
    if (!ctx) {
      throw new Error('codec.encode requires an EncryptionContext — AAD cannot be built without it')
    }
    const keyId = await resolvePrimaryKeyId()
    if (!keyId) {
      // No primary key resolvable: `encodeWithoutKeys` decides. It fails closed
      // for a half-provisioned device (a staged AK / prior unlock signals setup
      // already happened) and passes plaintext only for a device with no key
      // material, which the upload gate never lets reach this point.
      return encodeWithoutKeys(plaintext)
    }
    // A persisted primary key_id proves E2EE setup completed. If the DEK can't
    // be resolved right now (AK not staged yet after a reload, or unwrap
    // failure), FAIL CLOSED — never fall back to plaintext for a set-up account.
    const resolution = await resolveDEK(keyId)
    if ('failure' in resolution) {
      throw new Error('Encryption keys unavailable while E2EE is set up — refusing to upload plaintext')
    }
    const aad = encodeAAD(ctx.table, ctx.column, ctx.rowId, keyId)
    const { iv, ciphertext } = await encrypt(plaintext, resolution.dek, aad)
    return formatWireValue(keyId, iv, ciphertext)
  },

  async decode(encoded: string, ctx?: EncryptionContext): Promise<string> {
    if (!isEncryptedValue(encoded)) {
      return encoded
    }
    if (!isV2EncryptedValue(encoded)) {
      return decodeLegacyV1(encoded)
    }
    const parsed = parseWireValue(encoded)
    if (!parsed) {
      // Malformed v2 value — nothing to decrypt.
      return encoded
    }
    if (!ctx) {
      console.warn('[codec] v2 value decoded without EncryptionContext — cannot rebuild AAD, returning raw value')
      return encoded
    }
    const { keyId, iv, ciphertext } = parsed
    const resolution = await resolveDEKWithRetry(keyId)
    if ('failure' in resolution) {
      // Final pre-unlock fail-open fallback.
      return encoded
    }
    try {
      return await decrypt({ iv, ciphertext }, resolution.dek, encodeAAD(ctx.table, ctx.column, ctx.rowId, keyId))
    } catch (err) {
      console.warn('[codec] Decryption failed (AES-GCM auth), returning raw value:', err)
      return encoded
    }
  },
}
