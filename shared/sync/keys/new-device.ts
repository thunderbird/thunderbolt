/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  initialKeyId,
  isMintableKeyId,
  type EncryptionMetadataResponse,
  type FetchEnvelopeResponse,
  type KeyId,
  type RegisterDeviceResponse,
  type WrappedKeysListResponse,
} from '../../e2ee-types'
import type { DeviceAnchor } from '../crypto/canary'
import { createApprovalCodeContext } from '../crypto/device-approval-code'
import { createDeviceApprovalFingerprint } from '../crypto/device-approval-fingerprint'
import { DeviceApprovalError } from '../crypto/errors'
import { anchorVersion, keyringAnchorOpens, mintKeyringAnchor } from '../crypto/keyring-anchor'
import {
  exportMlKemPublicKey,
  exportPublicKey,
  generateKeyPair,
  generateMlKemKeyPair,
  unwrapAK,
  unwrapDEK,
  type OpenedAkEnvelope,
} from '../crypto/primitives'
import type { KeyStorage, StoredKeyPair } from './key-storage'

/** The keyring storage the core uses. Reached through this object at call time, never destructured. */
type NewDeviceKeys = Pick<
  KeyStorage,
  | 'getKeyPair'
  | 'storeKeyPair'
  | 'getAK'
  | 'getDEK'
  | 'getKeyringAnchor'
  | 'storeKeyringAnchor'
  | 'storeAK'
  | 'getAKKeyVersion'
  | 'getPrimaryKeyId'
  | 'stageWrappedDEKs'
  | 'pruneStagedDEKs'
  | 'storePrimaryKeyId'
  | 'storeKeyVersion'
>

export type NewDeviceApprovalDeps<Client> = {
  keys: NewDeviceKeys
  api: {
    registerDevice: (
      client: Client,
      body: { deviceId: string; publicKey: string; mlkemPublicKey: string; name?: string },
    ) => Promise<RegisterDeviceResponse>
    fetchMyEnvelope: (client: Client) => Promise<FetchEnvelopeResponse>
    fetchWrappedKeys: (client: Client) => Promise<WrappedKeysListResponse>
    fetchEncryptionMetadata: (client: Client) => Promise<EncryptionMetadataResponse>
  }
  /** Read at use, never at construction: the session can change under a long-lived core. */
  identity: { userId: () => string; deviceId: () => string; deviceName: () => string }
  /** Captures the account and key-store lifetime now; the returned fence throws once either has changed. */
  capture: () => () => void
  codec: { dropCachedPrimary: () => void; invalidateAdoptedKeyring: () => void; invalidateKeyringCache: () => void }
  /** Called each time an inbound account key is refused. */
  onRefusal: (err: AKAnchorError) => void
  /** Kept keys are extractable for a store that persists them as bytes; the app leaves it out. */
  extractableKeys?: boolean
}

/**
 * Why an inbound Account Key was refused. Reported verbatim in telemetry —
 * these are SYMPTOMS, not diagnoses, because the two underlying causes are not
 * distinguishable from the client:
 *
 * - `unopenable` — the candidate AK does not open the served DEK `"0"` row.
 *   Either the server paired a forged envelope with an honest keyring, or the
 *   envelope and the keyring were read either side of a concurrent rotation.
 * - `material-mismatch` — the candidate DOES open the row, but the key material
 *   inside is not what this device witnessed. Either the server minted a
 *   matching AK'/DEK-0' pair of its own, or DEK `"0"`'s material genuinely
 *   changed — which v2 never does legitimately (see the invariant note on
 *   `assertRotateKeyCoverage` and on `dbVersion` in `src/crypto/key-storage.ts`).
 * - `no-witness` — an established device (it holds an AK) has neither an anchor
 *   nor a local DEK `"0"` to mint one from. Unreachable honestly; it is what a
 *   server withholding `key_id "0"` produces, and refusing is what stops that
 *   from being a silent bypass.
 * - `stale-epoch` — the envelope seals an older `key_version` than the one this
 *   device's AK came from (or none, after the device has held a versioned one),
 *   or a lower primary pointer than the one in force. Honest servers never serve
 *   that; a replay of an older epoch does, and it passes the witness by
 *   construction because DEK `"0"` never changes.
 */
export type AKRefusalReason = 'unopenable' | 'material-mismatch' | 'no-witness' | 'stale-epoch'

/**
 * Thrown when a server-supplied Account Key cannot be tied back to this
 * device's local witness of DEK `"0"` (THU-869), or seals an older epoch or a
 * lower primary pointer than the AK this device already holds. The AK envelope is anonymous —
 * `wrapAK` needs only public keys the server itself stores — so a well-formed
 * envelope proves nothing about who minted the key inside it.
 *
 * Deliberately NOT retryable the way `RotationStaleError` is: retrying re-reads
 * the same untrusted envelope. Nothing is persisted, so the device keeps the
 * keys it already had, keeps working, and recovers by itself the moment an
 * openable envelope is served.
 */
export class AKAnchorError extends Error {
  readonly reason: AKRefusalReason

  constructor(reason: AKRefusalReason, options?: ErrorOptions) {
    super(`Refusing the account key the server supplied (${reason}). This may indicate tampering.`, options)
    this.name = 'AKAnchorError'
    this.reason = reason
  }
}

/**
 * The new-device approval rules, written once against the keyring storage and the app's ports: register
 * this device, receive and verify the account key an approving device sealed for it, and stage the keyring.
 */
export const createNewDeviceApproval = <Client>({
  keys,
  api,
  identity,
  capture,
  codec,
  onRefusal,
  extractableKeys,
}: NewDeviceApprovalDeps<Client>) => {
  /** Get existing key pairs from the key store or generate and store new ones. */
  const getOrCreateKeyPair = async (): Promise<StoredKeyPair> => {
    const assertCurrent = capture()
    const existing = await keys.getKeyPair()
    if (existing) {
      return existing
    }

    const ecdhKeyPair = await generateKeyPair(extractableKeys)
    const mlkemKeyPair = generateMlKemKeyPair()
    assertCurrent()
    await keys.storeKeyPair(
      ecdhKeyPair.privateKey,
      ecdhKeyPair.publicKey,
      mlkemKeyPair.publicKey,
      mlkemKeyPair.secretKey,
    )
    return {
      ecdhPrivateKey: ecdhKeyPair.privateKey,
      ecdhPublicKey: ecdhKeyPair.publicKey,
      mlkemPublicKey: mlkemKeyPair.publicKey,
      mlkemSecretKey: mlkemKeyPair.secretKey,
    }
  }

  /**
   * Register this device with the server and store the key pair.
   * Idempotent: reuses existing key pair from the key store if present.
   * Returns the registration response so the caller can determine first vs additional device.
   */
  const registerThisDevice = async (httpClient: Client): Promise<RegisterDeviceResponse> => {
    const assertCurrent = capture()
    const keyPair = await getOrCreateKeyPair()

    const publicKeyBase64 = await exportPublicKey(keyPair.ecdhPublicKey)
    const mlkemPublicKeyBase64 = exportMlKemPublicKey(keyPair.mlkemPublicKey)
    const deviceId = identity.deviceId()

    assertCurrent()
    return api.registerDevice(httpClient, {
      deviceId,
      publicKey: publicKeyBase64,
      mlkemPublicKey: mlkemPublicKeyBase64,
      name: identity.deviceName(),
    })
  }

  /** Fetched keyring + pointers, written to the key store as one unit. */
  type FetchedKeyring = {
    keys: Array<{ key_id: KeyId; wrapped_key: string }>
    primaryKeyId: KeyId
    keyVersion: number
  }

  /** Fetch the keyring and its pointers as one snapshot. */
  const fetchKeyring = async (httpClient: Client): Promise<FetchedKeyring> => {
    const [{ keys: wrappedKeys }, metadata] = await Promise.all([
      api.fetchWrappedKeys(httpClient),
      api.fetchEncryptionMetadata(httpClient),
    ])
    return { keys: wrappedKeys, primaryKeyId: metadata.primary_key_id, keyVersion: metadata.key_version }
  }

  /**
   * DEK `"0"`'s wrapped blob as the SERVER just served it.
   *
   * Never resolve this from the LOCAL staged blob: after a rotation that copy is
   * still wrapped under the OLD AK, so unwrapping it under a candidate new AK
   * fails and every legitimate rotation would be refused. The check reads the
   * served row; the mint reads the local one. Opposite directions, same key_id —
   * keep them apart.
   */
  const servedWrappedDek0 = (keyring: FetchedKeyring): string | null =>
    keyring.keys.find((key) => key.key_id === initialKeyId)?.wrapped_key ?? null

  /** DEK `"0"` as derived from purely LOCAL state, or null when either half is absent. */
  const localDek0 = async (): Promise<CryptoKey | null> => {
    const [ak, wrapped] = await Promise.all([keys.getAK(), keys.getDEK(initialKeyId)])
    if (!ak || !wrapped) {
      return null
    }
    return unwrapDEK(wrapped, ak, initialKeyId).catch(() => null)
  }

  /**
   * Create the local DEK `"0"` witness when this device has none, or replace it
   * when its on-disk format is superseded.
   *
   * MINTS FROM LOCAL STATE ONLY. Minting from a served keyring would hand the
   * adversary the check's own bypass: the skip condition is "no anchor", so a
   * server that simply omits `key_id "0"` from its keyring response guarantees no
   * device ever mints one and the guard never fires anywhere. That is how the
   * first draft of this fix managed to be a no-op.
   *
   * A CURRENT anchor is never rewritten — deliberately, and this is the subtle
   * part. "Re-mint whenever the anchor does not open under the local DEK `"0"`"
   * looks like a harmless self-heal and is not: when this was designed the DEK
   * wrapping (then AES-KW) carried no key_id binding, so a server could serve an
   * honest blob for a DIFFERENT key relabelled as `"0"`, it unwrapped fine, and a
   * re-mint would have quietly repointed the witness at a key the server chose.
   * `dekWrapAAD` (THU-893) now makes that relabel fail at unwrap, but write-once
   * stays: it is what makes the witness trustworthy independent of the wrapping
   * scheme, and DEK `"0"`'s material is immutable by invariant anyway.
   *
   * The cost of that choice is that a FOREIGN anchor — account A's, surviving on a
   * device now signed in as B because `clearLocalData` logs and continues when
   * `handleFullWipe` throws — wedges adoption until the next successful wipe.
   * Signing out again clears it, and the `device_id_taken` reset path already
   * does so incidentally.
   *
   * A version bump is therefore a deliberate trust-on-first-use moment: keep them
   * rare, and when a second format appears, verify the old anchor under the old
   * reader before replacing it rather than minting blind.
   */
  const reconcileKeyringAnchor = async (): Promise<void> => {
    const assertCurrent = capture()
    const anchor = await keys.getKeyringAnchor()
    if (anchor?.version === anchorVersion) {
      return
    }
    const dek0 = await localDek0()
    if (!dek0) {
      return
    }
    const mintedAnchor = await mintKeyringAnchor(dek0)
    assertCurrent()
    await keys.storeKeyringAnchor(mintedAnchor)
  }

  /**
   * Store an AK with the epoch and pointer its envelope sealed, then drop every
   * codec cache, the in-memory primary included, in every context. A warmed
   * encoder would otherwise keep encrypting under the old primary; until the new
   * DEKs are staged, encoding fails closed instead.
   *
   * Pending key requests are NOT settled here: the DEKs they wait for are staged
   * after this, and a decode retried now would find no key and keep the raw
   * ciphertext. The staging that follows settles them.
   */
  const publishAK = async (ak: CryptoKey, sealed: Pick<OpenedAkEnvelope, 'keyVersion' | 'primaryKeyId'>) => {
    await keys.storeAK(ak, sealed)
    codec.dropCachedPrimary()
  }

  /**
   * Refuse an envelope older than the state this device already holds. Both values
   * ride inside the envelope's auth tag, so a replay carries its own old ones,
   * whatever the served metadata says.
   *
   * - The epoch: an envelope must not seal an older `key_version` than the one the
   *   held AK came from. Once the device holds a versioned AK, an unversioned
   *   (0x02) envelope is refused too: it is either a replay from before the epoch
   *   was sealed or a writer that has not been updated.
   * - The primary pointer: minted key_ids only grow, because a mint takes the
   *   smallest unused id and keyring rows are never deleted. A lower sealed pointer
   *   is a return to a DEK a revocation retired. Every envelope format seals the
   *   pointer, so this also covers installations still on unversioned envelopes.
   *
   * A device with neither (new, or no pointer yet) accepts any envelope: its first
   * adoption is trust-on-first-use.
   */
  const assertNotOlderEpoch = async (envelope: OpenedAkEnvelope): Promise<void> => {
    const floor = (await keys.getAKKeyVersion()) ?? 0
    const primaryKeyId = await keys.getPrimaryKeyId()
    const olderEpoch = floor > 0 && (envelope.keyVersion ?? 0) < floor
    const olderPrimary = primaryKeyId !== null && Number(envelope.primaryKeyId) < Number(primaryKeyId)
    if (olderEpoch || olderPrimary) {
      throw new AKAnchorError('stale-epoch')
    }
  }

  /**
   * Refuse a candidate AK unless it proves it belongs to this account.
   *
   * The proof: unwrap the SERVED DEK `"0"` row under the candidate, then open
   * this device's local witness with the result. DEK `"0"`'s material is
   * immutable for the life of a v2 account — bootstrap and the v1 upgrade mint it
   * once, and every AK rotation re-wraps the SAME key (`rewrapKeyring`) — so this
   * passes for a legitimately rotated AK and fails for one the server minted. That
   * immutability is the whole reason the witness is a ciphertext UNDER DEK `"0"`
   * rather than a copy of its wrapping: a wrapping legitimately changes on every
   * rotation, so it could never be written once.
   *
   * A device with no witness and no AK is genuinely new: its first AK is
   * trust-on-first-use and cannot be otherwise, because it shares no secret with
   * the account and the only channel is the adversary. A device with an AK but no
   * witness is not new — see `no-witness`.
   *
   * FAILS CLOSED, unlike `runContinuityCheck` below, which has the same shape and
   * skips-and-swallows. That one is defence-in-depth behind a server-side proof;
   * this one is the only thing between a malicious server and every future write.
   *
   * The witness cannot tell epochs apart, since every epoch re-wraps the same
   * DEK `"0"`; `assertNotOlderEpoch` catches an older epoch.
   */
  const assertCandidateAKIsOurs = async (envelope: OpenedAkEnvelope, keyring: FetchedKeyring): Promise<void> => {
    await assertNotOlderEpoch(envelope)
    const candidate = envelope.ak
    const anchor = await keys.getKeyringAnchor()
    if (!anchor) {
      if (await keys.getAK()) {
        throw new AKAnchorError('no-witness')
      }
      return
    }

    const served = servedWrappedDek0(keyring)
    if (!served) {
      throw new AKAnchorError('unopenable')
    }
    const candidateDek0 = await unwrapDEK(served, candidate, initialKeyId).catch(() => null)
    if (!candidateDek0) {
      throw new AKAnchorError('unopenable')
    }
    if (!(await keyringAnchorOpens(anchor, candidateDek0))) {
      throw new AKAnchorError('material-mismatch')
    }
  }

  /**
   * The single place a server-supplied AK becomes this device's AK: verify it,
   * store it, and return the keyring that was verified WITH it.
   *
   * Returning the keyring is not a convenience — it is what lets callers persist
   * the exact snapshot that was checked. Re-fetching afterwards reopens the gap
   * the check exists to close (that was the follower-path defect, THU-869).
   *
   * Nothing is written on refusal: the device keeps the AK, keyring and pointer it
   * already had and carries on using them.
   */
  const acceptCandidateAK = async (httpClient: Client, candidate: OpenedAkEnvelope): Promise<FetchedKeyring> => {
    const assertCurrent = capture()
    await reconcileKeyringAnchor()
    const keyring = await fetchKeyring(httpClient)
    try {
      await assertCandidateAKIsOurs(candidate, keyring)
    } catch (err) {
      if (err instanceof AKAnchorError) {
        console.error(`[e2ee] refused an inbound account key (${err.reason}) — keeping the keys already in force`)
        onRefusal(err)
      }
      throw err
    }
    assertCurrent()
    await publishAK(candidate.ak, candidate)
    return keyring
  }

  /** Unwrap an AK envelope with this device's transport keys — key + sealed pointer. */
  const unwrapEnvelopeAK = async (wrappedCK: string): Promise<OpenedAkEnvelope> => {
    const keyPair = await keys.getKeyPair()
    if (!keyPair) {
      throw new Error('Key pair not found in the key store')
    }
    return unwrapAK(wrappedCK, keyPair.ecdhPrivateKey, keyPair.mlkemSecretKey, extractableKeys)
  }

  /**
   * Re-fetch this device's envelope and adopt the AK it carries, subject to the
   * DEK `"0"` witness check. Returns the verified keyring plus the pointer sealed
   * into the envelope — the pointer's ONLY trusted source (THU-890): it shares
   * the AK's auth tag, so the server cannot pair the account's real current AK
   * with a pointer of its choosing.
   *
   * A 404 propagates: for `refreshAK` a missing envelope means this device was
   * revoked, which must surface rather than look like a no-op. The one caller that
   * reads 404 as "not approved yet" narrows that catch itself.
   */
  const adoptEnvelopeAK = async (httpClient: Client): Promise<{ keyring: FetchedKeyring; primaryKeyId: KeyId }> => {
    const assertCurrent = capture()
    const { wrappedCK, attestation } = await api.fetchMyEnvelope(httpClient)
    const envelope = await unwrapEnvelopeAK(wrappedCK)
    await assertFirstEnvelopeRecipient(httpClient, envelope.ak, attestation)
    assertCurrent()
    const keyring = await acceptCandidateAK(httpClient, envelope)
    return { keyring, primaryKeyId: envelope.primaryKeyId }
  }

  /** Authenticate the first envelope's recipient before any key state becomes durable. */
  const assertFirstEnvelopeRecipient = async (
    httpClient: Client,
    ak: CryptoKey,
    attestation: string | null,
  ): Promise<void> => {
    if (await keys.getAK()) {
      return
    }
    const keyPair = await keys.getKeyPair()
    const metadata = await api.fetchEncryptionMetadata(httpClient)
    if (!keyPair || !attestation || !metadata.canary_iv || !metadata.canary_ctext) {
      throw new DeviceApprovalError('recipient-unverified')
    }
    // Lazy on purpose: keeps @noble out of the entry bundle.
    const { unwrapCanaryKey, verifyDeviceAttestation } = await import('../crypto/canary')
    try {
      const canaryKey = await unwrapCanaryKey(ak, identity.userId(), metadata.canary_iv, metadata.canary_ctext)
      if (
        await verifyDeviceAttestation(canaryKey, attestation, {
          userId: identity.userId(),
          deviceId: identity.deviceId(),
          ecdhPublicKey: await exportPublicKey(keyPair.ecdhPublicKey),
          mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
        })
      ) {
        return
      }
    } catch (cause) {
      throw new DeviceApprovalError('recipient-unverified', { cause })
    }
    throw new DeviceApprovalError('recipient-unverified')
  }

  /**
   * Does the locally stored AK still open the keyring the server just handed us?
   *
   * A CURRENCY probe, NOT a security check — `false` only means the AK was
   * rotated elsewhere and this device has not caught up. It cannot authenticate
   * anything: on the `refreshAK` path the stored AK has already been replaced by
   * the time it would run, and its outcome is attacker-chosen anyway, since
   * failing it is what TRIGGERS an adoption. Possession lives in
   * `assertCandidateAKIsOurs`. This function being mislabelled as a guard is how
   * `refreshAK` came to look protected while adopting unconditionally (THU-869).
   *
   * No local AK (first setup, mid-recovery) is not a contradiction — there is
   * nothing to be stale.
   */
  const keyringUnwrapsUnderLocalAK = async (keyring: FetchedKeyring): Promise<boolean> => {
    const ak = await keys.getAK()
    if (!ak) {
      return true
    }
    const probe = keyring.keys.find((key) => key.key_id === keyring.primaryKeyId) ?? keyring.keys[0]
    if (!probe) {
      return true
    }
    return unwrapDEK(probe.wrapped_key, ak, probe.key_id).then(
      () => true,
      () => false,
    )
  }

  /**
   * @param adoptedPrimaryKeyId - the pointer sealed into a JUST-ADOPTED AK
   *   envelope, when this apply follows an adoption. The served
   *   `metadata.primary_key_id` is NEVER stored (THU-890) — it is advisory: a
   *   grammar-valid rollback (`"0"` served after a rotation moved the primary to
   *   `"1"`) would re-open every key a revoked device copied. On the fast path
   *   (the stored AK still opens the keyring — same epoch) the pointer cannot
   *   have moved, so it is deliberately left alone.
   */
  const applyKeyring = async (keyring: FetchedKeyring, adoptedPrimaryKeyId?: KeyId): Promise<void> => {
    const assertCurrent = capture()
    // An empty keyring is never a legitimate state for an account that has one:
    // DEK "0" is minted at setup and retained for the life of the account. Left
    // unguarded it is DESTRUCTIVE rather than merely withholding — the currency
    // probe treats "nothing to unwrap" as current (`keyringUnwrapsUnderLocalAK`
    // returns true with no probe row), so the prune below would delete every
    // staged blob this device holds, including the only local copies a poisoned
    // keyring is repaired from (THU-871). Withholding is a documented DoS;
    // destroying local state on the strength of one response is not.
    if (keyring.keys.length === 0) {
      console.error('[e2ee] refused an empty keyring — keeping the staged DEKs this device already holds')
      return
    }
    // Witness DEK "0" BEFORE the staging below, so an established device mints
    // from the blob it already held rather than the one now arriving.
    assertCurrent()
    await reconcileKeyringAnchor()
    assertCurrent()
    await keys.stageWrappedDEKs(keyring.keys.map((key) => ({ keyId: key.key_id, wrappedKey: key.wrapped_key })))
    // Mirror the server's keyring rather than accumulating a superset of it: a
    // key_id that is gone server-side would otherwise keep a stale wrapped blob
    // here forever, which resolves to a permanent `unwrap-failed` (THU-871).
    assertCurrent()
    await keys.pruneStagedDEKs(keyring.keys.map((key) => key.key_id))
    // A non-mintable id is a steer — most sharply onto the decrypt-only `"v1"`
    // slot (THU-876) — even when it arrives sealed by an honest writer's bug.
    // Refuse it and keep the primary already in force, rather than rejecting the
    // whole keyring: the DEKs above are legitimate and needed for reads, so
    // failing here would turn a steer into a read outage.
    const pointerAdopted = adoptedPrimaryKeyId !== undefined && isMintableKeyId(adoptedPrimaryKeyId)
    if (pointerAdopted) {
      assertCurrent()
      await keys.storePrimaryKeyId(adoptedPrimaryKeyId)
    } else if (adoptedPrimaryKeyId !== undefined) {
      console.error(`[e2ee] refused a non-mintable primary key_id from the adopted envelope: '${adoptedPrimaryKeyId}'`)
    }
    assertCurrent()
    await keys.storeKeyVersion(keyring.keyVersion)
    // Again, for a device being ESTABLISHED: before the staging above it had no
    // local DEK "0" to witness, so the call at the top could not mint. Idempotent
    // — a device that already minted one hits the version check and returns.
    //
    // Minting here reads a blob that arrived in this very response, which is why
    // it is second rather than first. That is not a weakness added by ordering: a
    // device's FIRST witness is trust-on-first-use whatever it is derived from,
    // since a new device shares no secret with the account and an existing one
    // holds only blobs the server previously served. See the residuals in
    // `.red-team/thu-869-plan.md`.
    assertCurrent()
    await reconcileKeyringAnchor()
    // The plain invalidation deliberately KEEPS the codec's in-memory primary
    // pointer, so an adoption that moved it must use the pointer-clearing variant
    // — in every context, not just this one. The rotating device already does the
    // equivalent in `runAKRotation`; without this, every warmed SURVIVING device
    // keeps encoding under the pre-rotation primary — the DEK the revoked device
    // retains — for the rest of its session.
    if (pointerAdopted) {
      assertCurrent()
      codec.invalidateAdoptedKeyring()
    } else {
      assertCurrent()
      codec.invalidateKeyringCache()
    }
  }

  /**
   * Stage the full server-side keyring into the key store for the SharedWorker: fetch
   * every wrapped DEK (including the `"v1"` slot), refresh the primary key_id +
   * key_version from metadata, and invalidate the codec caches so encoders pick
   * up the new state.
   *
   * INVARIANT: never leave the key store holding DEKs the stored AK cannot unwrap.
   * The server wraps every DEK under the CURRENT AK, so staging blindly onto a
   * device whose AK was rotated elsewhere produces a keyring that opens nothing —
   * every decode then fails open to raw ciphertext until something escalates to
   * `unwrap-failed`. Probing the primary before the write and adopting the
   * rotated AK first keeps the two halves consistent by construction.
   *
   * Track F wires the responder's zero-arg `stageKeyring: () => Promise<void>`
   * with `() => stageKeyring(client)`.
   */
  const stageKeyring = async (httpClient: Client): Promise<void> => {
    const assertCurrent = capture()
    const keyring = await fetchKeyring(httpClient)
    // The fast path also requires a local pointer: the pointer's only trusted
    // source is the AK envelope (THU-890), so a device that somehow lost its
    // pointer alone must re-adopt to restore it — never take the metadata value.
    if ((await keys.getPrimaryKeyId()) !== null && (await keyringUnwrapsUnderLocalAK(keyring))) {
      assertCurrent()
      await applyKeyring(keyring)
      return
    }
    // Behind a rotation (or missing its pointer). Adopt, and apply the keyring
    // the adoption VERIFIED — not the one fetched above, which was never tied to
    // the new AK — with the pointer the envelope sealed.
    assertCurrent()
    const adopted = await adoptEnvelopeAK(httpClient)
    assertCurrent()
    await applyKeyring(adopted.keyring, adopted.primaryKeyId)
  }

  /**
   * Refresh this device's AK after a rotation (key_version bump or DEK-unwrap
   * failure): re-fetch the replaced envelope, verify the AK it carries against
   * this device's DEK `"0"` witness, store it, and persist the keyring that was
   * verified with it. Without this, no remaining device can read
   * post-revocation data.
   *
   * Previously this called `stageKeyring`, which adopted a SECOND time from a
   * separately-fetched keyring — two unverified adoptions per refresh, and the
   * inner one is what made the currency probe look like a guard (THU-869).
   *
   * Track F wires the responder's zero-arg `refreshAK: () => Promise<void>` with
   * `() => refreshAK(client)`.
   */
  const refreshAK = async (httpClient: Client): Promise<void> => {
    const assertCurrent = capture()
    const adopted = await adoptEnvelopeAK(httpClient)
    assertCurrent()
    await applyKeyring(adopted.keyring, adopted.primaryKeyId)
  }

  /**
   * `refreshAK` for the rotation paths, tolerant of one torn read.
   *
   * The envelope and the keyring are two requests. A rotation landing between
   * them yields an envelope from one epoch and a keyring from the next, so the
   * candidate AK cannot open the served DEK `"0"` and the witness check refuses —
   * on a perfectly honest server. Both rotation callers run exactly when that is
   * likely (one of them IS the "another device rotated first" branch) and both are
   * user-facing, so the retry is the difference between "please try again" and
   * telling someone their server may be tampering with their account.
   *
   * Only `unopenable` is retried. `material-mismatch` and `no-witness` are not
   * timing artefacts — re-reading cannot change them, and they must surface.
   */
  const refreshAKForRotation = async (httpClient: Client): Promise<void> => {
    const assertCurrent = capture()
    try {
      assertCurrent()
      await refreshAK(httpClient)
    } catch (err) {
      if (err instanceof AKAnchorError && err.reason === 'unopenable') {
        assertCurrent()
        await refreshAK(httpClient)
        return
      }
      throw err
    }
  }

  /** Compute the pending device's confirmation from local keys, never a served device row. */
  const getThisDeviceApprovalFingerprint = async (): Promise<string> =>
    createDeviceApprovalFingerprint(await getThisDeviceAnchor())

  /** New device: the approval-code context for one session, from local keys only (like the fingerprint). */
  const getThisDeviceApprovalCodeContext = async (sessionId: string): Promise<string> =>
    createApprovalCodeContext(await getThisDeviceAnchor(), sessionId)

  /** This device's account, id and public keys, read from local storage only: never the server's copy. */
  const getThisDeviceAnchor = async (): Promise<DeviceAnchor> => {
    const keyPair = await keys.getKeyPair()
    if (!keyPair) {
      throw new Error('Key pair not found in the key store')
    }
    return {
      userId: identity.userId(),
      deviceId: identity.deviceId(),
      ecdhPublicKey: await exportPublicKey(keyPair.ecdhPublicKey),
      mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
    }
  }

  /**
   * The post-fetch half of a new device's approval check: open the envelope the approving device sealed,
   * authenticate its recipient, verify the account key against this device's witness and store it with
   * the keyring it was verified with. Takes the caller's fence, captured before it fetched the envelope,
   * so a wipe during that fetch still cancels the writes.
   */
  const receiveEnvelope = async (
    httpClient: Client,
    envelope: FetchEnvelopeResponse,
    assertCurrent: () => void,
  ): Promise<void> => {
    const opened = await unwrapEnvelopeAK(envelope.wrappedCK)
    await assertFirstEnvelopeRecipient(httpClient, opened.ak, envelope.attestation)
    assertCurrent()
    const keyring = await acceptCandidateAK(httpClient, opened)
    assertCurrent()
    await applyKeyring(keyring, opened.primaryKeyId)
  }

  return {
    getOrCreateKeyPair,
    registerThisDevice,
    fetchKeyring,
    reconcileKeyringAnchor,
    publishAK,
    assertNotOlderEpoch,
    assertCandidateAKIsOurs,
    assertFirstEnvelopeRecipient,
    applyKeyring,
    stageKeyring,
    refreshAK,
    refreshAKForRotation,
    receiveEnvelope,
    getThisDeviceApprovalFingerprint,
    getThisDeviceApprovalCodeContext,
  }
}
