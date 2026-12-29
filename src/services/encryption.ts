/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type HttpClient } from '@/contexts'
// Type only: canary itself stays lazy-loaded (loadCanary below).
import type { DeviceAnchor } from '@/crypto/canary'
import { createHandleError } from '@/lib/error-utils'
import { HttpError } from '@/lib/http'
import { trackError } from '@/lib/posthog'
import {
  generateAK,
  generateKeyPair,
  generateMlKemKeyPair,
  reimportAsNonExtractable,
  exportPublicKey,
  importPublicKey,
  exportMlKemPublicKey,
  importMlKemPublicKey,
  isUsableMlKemPublicKey,
  wrapAK,
  rewrapAK,
  unwrapAK,
  importOrgPublicKey,
  OrgEscrowKeyError,
  wrapAKForOrg,
  wrapDEK,
  unwrapDEK,
  mintDEK,
  rewrapKeyring,
  unwrapLegacyCK,
  DecryptionError,
  decrypt,
  encrypt,
  storeKeyPair,
  getKeyPair,
  openBindNonce,
  storeAK,
  getAK,
  getAKKeyVersion,
  storeDEK,
  getDEK,
  getLegacyCK,
  stageWrappedDEKs,
  pruneStagedDEKs,
  storePrimaryKeyId,
  getPrimaryKeyId,
  storeKeyVersion,
  getKeyVersion,
  type OpenedAkEnvelope,
  storeKeyringAnchor,
  getKeyringAnchor,
  isAKUnverified,
  markAKUnverified,
  mintKeyringAnchor,
  keyringAnchorOpens,
  anchorVersion,
  clearAllKeys,
  ValidationError,
  type StoredKeyPair,
} from '@/crypto'
import { supportsKeyStoreLock, withKeyStoreLock, type KeyStoreLock } from '@/crypto/key-store-lock'
import type { RecoveryKeyPair } from '@/crypto/recovery-key'
import type { SealedPasskeyKeyPair } from '@/crypto/passkey-key'
import { requireEncryptedSyncSupport } from '@/lib/encrypted-sync-support'
import { createEncryptionOperationClient } from './encryption-request'
import {
  captureKeyStorageLifetime,
  EncryptionOperationCancelledError,
  getEncryptionOperationSignal,
} from '@/crypto/key-storage-lifetime'
import { getAuthToken, getDeviceId } from '@/lib/auth-token'
import { isSsoMode } from '@/lib/auth-mode'
import {
  clearRecoveryPhrasePending,
  dispatchRecoveryPhraseChanged,
  markRecoveryPhrasePending,
} from '@/lib/recovery-phrase-pending'
import { getDeviceDisplayName } from '@/lib/platform'
import { getCachedSession } from '@/lib/session-cache'
import { pinnedOrgEscrowPublicKey } from '@/lib/org-escrow'
import { DeviceApprovalError } from '@/crypto/errors'
import { createDeviceApprovalFingerprint, matchesDeviceApprovalFingerprint } from '@/crypto/device-approval-fingerprint'
import {
  type ApprovalCodeConfirmation,
  createApprovalCodeContext,
  deriveVerifiedApprovalCode,
  matchesApprovalCode,
} from '@/crypto/device-approval-code'
import { StepUpVerificationError, stepUpRefusalCode } from '@/lib/step-up'
import {
  bindSession,
  fetchBindChallenge,
  registerDevice,
  storeEnvelope,
  fetchMyEnvelope,
  fetchEncryptionMetadata,
  fetchWrappedKeys,
  fetchWrappedKey,
  fetchEnvelopeTargets,
  fetchChallenge,
  postRotate,
  postStepUpRequest,
  postUpgrade,
  denyDevice as denyDeviceApi,
  revokeDevice as revokeDeviceApi,
  setDeviceNodeId as setDeviceNodeIdApi,
  type RegisterDeviceResponse,
} from '@/api/encryption'
import { getDb } from '@/db/database'
import {
  encPrefix,
  dropCachedPrimary,
  encV2Prefix,
  invalidateAdoptedKeyring,
  invalidateKeyringCache,
  resetCodecState,
} from '@/db/encryption'
import { encryptedColumnsMap } from '@/db/encryption'
import { sql } from 'drizzle-orm'
import {
  initialKeyId,
  isMintableKeyId,
  legacyKeyId,
  type ChallengeOperation,
  type ChallengeProof,
  type EncryptionMetadataResponse,
  type KeyId,
  type PasskeySlotRequest,
  type RecoverySlotRequest,
  type WrappedKeyEntry,
} from '@shared/e2ee-types'

/**
 * The canary/signing and recovery-key modules carry ~44 KB (minified) of
 * @noble P-256/BIP-39 code that only these user-initiated flows need, so they
 * load lazily to stay out of the entry bundle (see src/crypto/index.ts).
 * Every caller is already network-bound, so the one-time chunk fetch is free.
 */
const loadCanary = () => import('@/crypto/canary')
const loadRecoveryKey = () => import('@/crypto/recovery-key')
const loadPasskeyKey = () => import('@/crypto/passkey-key')

// =============================================================================
// Errors
// =============================================================================

/**
 * Thrown when POST /encryption/rotate rejects the payload (4xx) — the local
 * view of the keyring/devices/signing key was stale. Local state has already
 * been refreshed (`refreshAK`); the caller should simply retry the rotation.
 */
/**
 * Re-exported from `@/lib/step-up`, where every gated action shares it. On a
 * rotate this means the recovery re-anchor was refused: NOT staleness — local
 * state is fine and nothing is refreshed; the caller re-prompts for the code.
 */
export { StepUpVerificationError } from '@/lib/step-up'

export class RotationStaleError extends Error {
  constructor(options?: ErrorOptions) {
    super('Key rotation state was stale — state refreshed, retry the rotation', options)
    this.name = 'RotationStaleError'
  }
}

/**
 * The statuses `POST /encryption/rotate` answers when this device's view of the
 * keyring is out of date: 400 from the coverage assertions (the submitted set
 * no longer matches the server's) and 409 from a minted key_id that already
 * exists. Every other 4xx means something else entirely and must not be read as
 * "someone rotated first" — see the call site.
 */
const rotationStaleStatuses = new Set([400, 409])

/**
 * Thrown when this device's key material is too stale to derive the current
 * signing key (the served canary does not open under the local AK) on a path
 * that DELIBERATELY does not refresh — device revocation (THU-872). Refreshing
 * adopts server-supplied key material, and an emergency cut must not depend on
 * a fallible, attacker-influenced adoption running silently inside it: the UI
 * surfaces an explicit "refresh keys, then retry" step instead.
 */
export class StaleKeyMaterialError extends Error {
  constructor(options?: ErrorOptions) {
    super("This device's encryption keys are out of date — refresh keys and retry", options)
    this.name = 'StaleKeyMaterialError'
  }
}

/**
 * Thrown when a device revocation cut server access but the AK rotation that
 * locks the device out did not land (THU-887). The `cause` is the underlying
 * rotation failure.
 *
 * Its whole job is to record WHICH SIDE of the cut the failure happened on. The
 * original defect was a UI that could not tell the difference and therefore said
 * nothing; a message that hedges every outcome would be barely better. Because
 * this type exists, a pre-cut failure can honestly say "nothing was changed" and
 * a post-cut one can say "access was cut, your keys were not rotated" — see
 * `describeRevokeFailure`.
 *
 * Recoverable, and not by retrying the revoke: the device is already revoked, so
 * the outstanding work is the rotation alone (`finishDeviceLockout`). The server
 * reports the account's outstanding rotations via `fetchLockoutPending`, so this
 * error is the prompt, never the record.
 */
export class LockoutIncompleteError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'The device lost access, but the account key was not rotated, so the device still holds a usable key.',
      options,
    )
    this.name = 'LockoutIncompleteError'
  }
}

/**
 * Thrown when the recovery anchor served for a phrase-preserving re-anchor
 * carries no attestation, or one that does not verify under this device's own
 * key material (THU-865). Deliberately NOT retryable: retrying re-reads the
 * same untrusted anchor. Either the server is substituting recovery keys to
 * capture the next AK, or the account predates the attestation column — in
 * which case one explicit recovery-phrase change re-anchors it legitimately.
 */
/**
 * Thrown when a device in the served recipient set carries no attestation, or
 * one that does not verify under this device's own key material.
 *
 * The AK envelope is ANONYMOUS — wrapping needs only public keys, which the
 * server stores — so without this check a row the server writes into `devices`
 * with its own keys is wrapped for by the next rotation like any other device,
 * and the server unwraps the account key. Same shape as `RecoveryAnchorError`,
 * same policy: NOT retryable, because retrying re-reads the same untrusted list.
 */
export class DeviceAnchorError extends Error {
  constructor(deviceIds: string[], options?: ErrorOptions) {
    super(
      `The account key was not replaced: ${deviceIds.length} device(s) the server listed could not be ` +
        'verified against this device. This may indicate tampering.',
      options,
    )
    this.name = 'DeviceAnchorError'
  }
}

export class RecoveryAnchorError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'The recovery keys the server supplied could not be verified against this device — ' +
        'refusing to re-anchor the account key. This may indicate tampering.',
      options,
    )
    this.name = 'RecoveryAnchorError'
  }
}

/**
 * The passkey-slot counterpart of `RecoveryAnchorError`: the served passkey
 * public keys do not carry a valid attestation, or can't be wrapped to, so a
 * rotation refuses to re-wrap the AK to them. Removing the passkey (a rotation that drops the slot without
 * reading it) is the way out.
 */
export class PasskeyAnchorError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'The passkey keys the server supplied could not be verified against this device — ' +
        'refusing to re-anchor the account key. This may indicate tampering.',
      options,
    )
    this.name = 'PasskeyAnchorError'
  }
}

/**
 * Thrown when a recovery phrase opens an account key whose DEK `"0"` the
 * phrase's continuity seal does not vouch for, or when that seal is missing.
 * The recovery envelope is anonymous, so after forcing a device to wipe, a
 * server could otherwise get the correct phrase to install a key set it minted.
 * Nothing is stored or trusted, so the same phrase works again once an honest
 * key set is served.
 */
export class RecoveryContinuityError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Your recovery phrase is correct, but the account key the server supplied does not belong to it. ' +
        'Nothing was changed on this device. This may indicate tampering.',
      options,
    )
    this.name = 'RecoveryContinuityError'
  }
}

/**
 * Thrown when recovery with a v1 phrase loses the upgrade race: another device
 * migrated the account first, so the v1 phrase stopped working. Nothing was
 * stored; this device needs approval or the new phrase.
 */
export class V1UpgradeRaceError extends Error {
  constructor(options?: ErrorOptions) {
    super('Another device upgraded this account first, so the v1 recovery phrase no longer works.', options)
    this.name = 'V1UpgradeRaceError'
  }
}

/**
 * The passkey counterpart of `RecoveryContinuityError`: the passkey opened a
 * SEALED slot whose seal is missing or does not vouch for the DEK `"0"` it
 * unwraps, or a legacy slot that carries a seal it can never have. Nothing is
 * stored or trusted.
 */
export class PasskeyContinuityError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "This passkey unlocked keys that don't belong to your account, so nothing was changed on this device.",
      options,
    )
    this.name = 'PasskeyContinuityError'
  }
}

/**
 * Thrown before any request when a device whose account key is marked
 * unverified tries to extend trust in it: approving a device, changing the
 * phrase, or adding or updating a passkey. That key was adopted without a
 * continuity check and may be one a server minted, so it must not reach anyone
 * else or be sealed to a new phrase or passkey.
 */
export class UnverifiedAccountKeyError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "This device's encryption keys couldn't be verified, so it can't extend trust in them. " +
        'Use a device that was trusted before.',
      options,
    )
    this.name = 'UnverifiedAccountKeyError'
  }
}

/**
 * Thrown when the backend predates the passkey seal (its metadata carries no
 * `passkey_continuity` key), so a sealed slot could be written but its seal
 * never stored. Retryable once the backend is updated.
 */
export class PasskeyContinuityUnsupportedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Passkey updates aren't available yet. Try again later.", options)
    this.name = 'PasskeyContinuityUnsupportedError'
  }
}

/** Thrown when the passkey the user checked derives neither format of the stored slot. */
export class PasskeyMismatchError extends Error {
  constructor(options?: ErrorOptions) {
    super("This passkey doesn't match the one saved for sync. Remove it and add it again.", options)
    this.name = 'PasskeyMismatchError'
  }
}

/** Fail closed, before any request, on a device whose account key is unverified. */
const assertAKVerified = async (): Promise<void> => {
  if (await isAKUnverified()) {
    throw new UnverifiedAccountKeyError()
  }
}

/**
 * Thrown when a phrase-preserving re-anchor finds no recovery slot on the
 * account: the new AK cannot be wrapped to a virtual device that was never
 * written, and minting a phrase here would silently strand the one the user
 * holds. Like `RecoveryAnchorError`, the way out is one explicit recovery-phrase
 * change, which anchors the slot properly — so the revoke dialog routes both to
 * the same action.
 */
export class MissingRecoverySlotError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Account has no recovery slot — the account key cannot be rotated without changing the recovery phrase',
      options,
    )
    this.name = 'MissingRecoverySlotError'
  }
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

// =============================================================================
// Shared helpers
// =============================================================================

/**
 * The authenticated user's account id — the `rowId` bound into the canary AAD
 * (`canaryAAD(userId, akCanaryAnchor)`). Read from the cached Better Auth
 * session (same localStorage identity source the bearer token uses offline).
 * The canary is written and verified on every device, so this MUST equal the
 * backend's `sessionUser.id`; it fails loud if unavailable.
 */
const getUserId = (): string => {
  const userId = getCachedSession()?.user?.id
  if (!userId) {
    throw new Error('User id not available — cannot bind canary AAD')
  }
  return userId
}

/** Fence account-key mutations to the account and key-store lifetime that started them. */
const captureEncryptionOperation = (): (() => void) => {
  const assertLifetime = captureKeyStorageLifetime()
  const userId = getCachedSession()?.user?.id
  return () => {
    assertLifetime()
    if (getCachedSession()?.user?.id !== userId) {
      throw new EncryptionOperationCancelledError()
    }
  }
}

/** Get existing key pairs from IndexedDB or generate and store new ones. */
const getOrCreateKeyPair = async (): Promise<StoredKeyPair> => {
  const assertCurrent = captureEncryptionOperation()
  const existing = await getKeyPair()
  if (existing) {
    return existing
  }

  const ecdhKeyPair = await generateKeyPair()
  const mlkemKeyPair = generateMlKemKeyPair()
  assertCurrent()
  await storeKeyPair(ecdhKeyPair.privateKey, ecdhKeyPair.publicKey, mlkemKeyPair.publicKey, mlkemKeyPair.secretKey)
  return {
    ecdhPrivateKey: ecdhKeyPair.privateKey,
    ecdhPublicKey: ecdhKeyPair.publicKey,
    mlkemPublicKey: mlkemKeyPair.publicKey,
    mlkemSecretKey: mlkemKeyPair.secretKey,
  }
}

/**
 * Recover the canary key from local key material: AK → unwrap the served canary
 * (THU-872 — the canary is anchored to the ACCOUNT KEY, so only a device holding
 * the current AK can open it; a revoked device's retained DEK "0" derives
 * nothing). The seed never surfaces to script; the returned handle feeds the
 * deterministic ECDSA signing keypair used for challenge proofs.
 *
 * Throws `DecryptionError` when the canary does not open under the local AK —
 * the signature of a stale AK after a rotation elsewhere.
 */
const readCanaryKey = async (httpClient: HttpClient): Promise<CryptoKey> => {
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (!metadata.canary_iv || !metadata.canary_ctext) {
    throw new Error('Canary is not set up on the server')
  }
  const ak = await getAK()
  if (!ak) {
    throw new Error('Account key not found in IndexedDB')
  }
  const { unwrapCanaryKey } = await loadCanary()
  return unwrapCanaryKey(ak, getUserId(), metadata.canary_iv, metadata.canary_ctext)
}

/**
 * `readCanaryKey` with the stale-AK self-heal: on a canary that does not open,
 * refresh this device's AK (witness-gated, `refreshAK`) and retry ONCE.
 * `refresh: false` is the device-revocation variant (THU-872): the emergency
 * cut must not have a server-driven key adoption running silently inside it,
 * so it surfaces `StaleKeyMaterialError` for an EXPLICIT refresh-then-retry
 * step instead.
 */
const getCanaryKey = async (httpClient: HttpClient, opts: { refresh?: boolean } = {}): Promise<CryptoKey> => {
  const assertCurrent = captureEncryptionOperation()
  try {
    return await readCanaryKey(httpClient)
  } catch (err) {
    if (!(err instanceof DecryptionError)) {
      throw err
    }
    if (opts.refresh === false) {
      throw new StaleKeyMaterialError({ cause: err })
    }
    assertCurrent()
    await refreshAK(httpClient)
    return readCanaryKey(httpClient)
  }
}

/**
 * Build a ChallengeProof for a trust-sensitive operation: fetch a single-use
 * nonce and sign `nonce ‖ operation ‖ deviceId` with the signing key derived
 * from the canary key. Pass `canaryKey` when it is already in hand (recovery);
 * otherwise it is recovered from local key material.
 */
const buildProof = async (
  httpClient: HttpClient,
  operation: ChallengeOperation,
  canaryKey?: CryptoKey,
): Promise<ChallengeProof> => {
  const key = canaryKey ?? (await getCanaryKey(httpClient))
  const { nonce } = await fetchChallenge(httpClient, operation)
  const deviceId = getDeviceId()
  const { signChallenge } = await loadCanary()
  const signature = await signChallenge(key, nonce, operation, deviceId)
  return { signature, nonce, operation, deviceId }
}

/**
 * Wrap `ak` to the operator's hybrid escrow key (THU-804), if this BUILD pins one,
 * bound to `userId`. Returns `undefined` otherwise — callers spread it into
 * request bodies, where `JSON.stringify` simply omits the field. A pin that is
 * P-256 only or malformed throws: a misconfigured build must not keep escrowing.
 *
 * The pin is the whole trust root (THU-866, C11). No server response is consulted
 * here — not a key, not an enabled flag — which is what makes escrow unsteerable:
 * a lying server can neither redirect the AK to a key it holds nor suppress the
 * operator's copy. A build with no pin escrows nothing, no matter what the server
 * claims. The server keeps only `ORG_ESCROW_ENABLED`, to make the envelope
 * mandatory.
 *
 * Always call this with the NEW AK of the flow (the same key being wrapped into
 * the device envelopes) — never the old one.
 */
export const buildOrgEnvelope = async (ak: CryptoKey, userId: string): Promise<string | undefined> => {
  const pinnedPublicKey = pinnedOrgEscrowPublicKey()
  if (!pinnedPublicKey) {
    return undefined
  }
  return wrapAKForOrg(ak, await importOrgPublicKey(pinnedPublicKey), userId)
}

/**
 * Whether this build's escrow pin can be used: true when no pin is set, false
 * when it is P-256 only or malformed. Such a build fails every flow that mints
 * an account key, so the UI can say so instead of offering a retry.
 */
export const isPinnedOrgEscrowKeyUsable = async (): Promise<boolean> => {
  const pinnedPublicKey = pinnedOrgEscrowPublicKey()
  if (!pinnedPublicKey) {
    return true
  }
  try {
    await importOrgPublicKey(pinnedPublicKey)
    return true
  } catch (err) {
    if (err instanceof OrgEscrowKeyError) {
      return false
    }
    throw err
  }
}

// =============================================================================
// Recovery slot — the recovery phrase as a virtual device
// =============================================================================

/**
 * The phrase-derived hybrid PUBLIC keys an AK is wrapped to. Structurally a
 * subset of `StoredKeyPair`, so a freshly derived recovery keypair passes
 * directly; a re-anchor passes keys imported from server metadata.
 */
type RecoveryPublicKeys = { ecdhPublicKey: CryptoKey; mlkemPublicKey: Uint8Array }

/**
 * Wrap `ak` for the recovery phrase's virtual device. Wrapping needs only the
 * public halves, which is what lets any trusted device rotate the AK without
 * ever seeing the phrase.
 *
 * `canaryKey` must be the one belonging to the SAME write — the newly minted
 * canary on a rotation/upgrade, or the just-created one at first-device setup.
 * Signing the anchor with it (THU-865) is what lets the next rotating device
 * verify these public keys instead of trusting whatever the server serves.
 *
 * A newly minted phrase also seals the account's DEK `"0"` (`dek0`), which is
 * what lets a wiped device check the AK the phrase later opens. A re-anchor
 * sends no seal and the server keeps the stored one.
 */
const buildRecoverySlot = async (
  ak: CryptoKey,
  recovery: RecoveryPlan,
  canaryKey: CryptoKey,
  primaryKeyId: KeyId,
  keyVersion: number,
  dek0: CryptoKey,
): Promise<RecoverySlotRequest> => {
  if (recovery.mode === 'new') {
    await assertAKVerified()
  }
  const { publicKeys } = recovery
  const recoveryEcdhPublicKey = await exportPublicKey(publicKeys.ecdhPublicKey)
  const recoveryMlkemPublicKey = exportMlKemPublicKey(publicKeys.mlkemPublicKey)
  const { signRecoveryAttestation } = await loadCanary()
  const { sealRecoveryContinuity } = await loadRecoveryKey()
  return {
    recoveryEcdhPublicKey,
    recoveryMlkemPublicKey,
    recoveryWrappedAK: await wrapAK(ak, publicKeys.ecdhPublicKey, publicKeys.mlkemPublicKey, primaryKeyId, keyVersion),
    recoveryAttestation: await signRecoveryAttestation(canaryKey, {
      userId: getUserId(),
      kdfSalt: recovery.kdfSalt,
      recoveryEcdhPublicKey,
      recoveryMlkemPublicKey,
    }),
    recoveryContinuity:
      recovery.mode === 'new'
        ? await sealRecoveryContinuity(dek0, recovery.publicKeys.continuityKey, getUserId())
        : undefined,
  }
}

/**
 * How a write path anchors the recovery slot. `kdfSalt` travels with the plan
 * because it is what re-derives the keypair from the phrase: minting a new
 * phrase mints a new salt, and re-anchoring MUST resubmit the stored one.
 */
type RecoveryPlan = { kdfSalt: string; publicKeys: RecoveryPublicKeys } & (
  | { mode: 'keep' }
  | { mode: 'new'; recoveryPhrase: string; publicKeys: RecoveryKeyPair }
)

/** Mint a fresh 24-word phrase and the recovery keypair it derives. */
const mintRecoveryPlan = async (): Promise<Extract<RecoveryPlan, { mode: 'new' }>> => {
  const { generateRecoverySeed, encodeRecoverySeed, generateKdfSalt, deriveRecoveryKeyPairFromSeed } =
    await loadRecoveryKey()
  const seed = generateRecoverySeed()
  const recoveryPhrase = encodeRecoverySeed(seed)
  const kdfSalt = generateKdfSalt()
  return { mode: 'new', recoveryPhrase, kdfSalt, publicKeys: await deriveRecoveryKeyPairFromSeed(seed, kdfSalt) }
}

/**
 * Re-anchor to the phrase the user already has: read the stored recovery public
 * keys and salt so the new AK is wrapped to the SAME virtual device. Null
 * columns on a v2 account mean the recovery slot was never written — fail loud
 * rather than silently minting a phrase the user would never be shown.
 *
 * THE SERVED ANCHOR IS NOT TRUSTED (THU-865). Wrapping the new AK needs only
 * public keys, so a malicious server that substitutes its own here would receive
 * the AK and could then recover the account with a phrase it chose — silently,
 * on any routine device revoke. The attestation closes that: it is verified
 * against a signing key derived from `canaryKey`, which the caller recovered
 * from its OWN key material (`getCanaryKey`), so only a keyring holder could
 * have produced it. Fail closed — never adopt an unverifiable anchor.
 */
const readStoredRecoveryPlan = async (httpClient: HttpClient, canaryKey: CryptoKey): Promise<RecoveryPlan> => {
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (!metadata.kdf_salt || !metadata.recovery_ecdh_public_key || !metadata.recovery_mlkem_public_key) {
    throw new MissingRecoverySlotError()
  }
  const anchor = {
    userId: getUserId(),
    kdfSalt: metadata.kdf_salt,
    recoveryEcdhPublicKey: metadata.recovery_ecdh_public_key,
    recoveryMlkemPublicKey: metadata.recovery_mlkem_public_key,
  }
  const { verifyRecoveryAttestation } = await loadCanary()
  if (
    !metadata.recovery_attestation ||
    !(await verifyRecoveryAttestation(canaryKey, metadata.recovery_attestation, anchor))
  ) {
    throw new RecoveryAnchorError()
  }
  return {
    mode: 'keep',
    kdfSalt: metadata.kdf_salt,
    publicKeys: {
      ecdhPublicKey: await importPublicKey(metadata.recovery_ecdh_public_key),
      mlkemPublicKey: importMlKemPublicKey(metadata.recovery_mlkem_public_key),
    },
  }
}

// =============================================================================
// Passkey slot — the account's passkey as a second, optional virtual device
// =============================================================================

/**
 * How a rotation treats the passkey slot: re-anchor the stored one to its same
 * public keys (`keep`), write a newly enrolled or migrated SEALED slot (`new`),
 * or write none, which is also how a slot is removed.
 */
type PasskeyPlan =
  | { mode: 'none' }
  | { mode: 'keep'; credentialId: string; publicKeys: RecoveryPublicKeys }
  | { mode: 'new'; credentialId: string; publicKeys: SealedPasskeyKeyPair }

/**
 * Wrap `ak` for the passkey's virtual device and sign its anchor with THIS
 * write's canary key — the passkey counterpart of `buildRecoverySlot`. A 'none'
 * plan contributes no fields, which is what clears the slot server-side. A
 * `new` slot also seals `dek0` to the passkey; a re-anchor sends no seal and the
 * server keeps the stored one.
 */
const buildPasskeySlot = async (
  ak: CryptoKey,
  plan: PasskeyPlan,
  canaryKey: CryptoKey,
  primaryKeyId: KeyId,
  keyVersion: number,
  dek0: CryptoKey,
): Promise<Partial<PasskeySlotRequest>> => {
  if (plan.mode === 'none') {
    return {}
  }
  if (plan.mode === 'new') {
    await assertAKVerified()
  }
  const { sealPasskeyContinuity } = await loadPasskeyKey()
  const passkeyEcdhPublicKey = await exportPublicKey(plan.publicKeys.ecdhPublicKey)
  const passkeyMlkemPublicKey = exportMlKemPublicKey(plan.publicKeys.mlkemPublicKey)
  const { signPasskeyAttestation } = await loadCanary()
  return {
    passkeyCredentialId: plan.credentialId,
    passkeyEcdhPublicKey,
    passkeyMlkemPublicKey,
    passkeyWrappedAK: await wrapAK(
      ak,
      plan.publicKeys.ecdhPublicKey,
      plan.publicKeys.mlkemPublicKey,
      primaryKeyId,
      keyVersion,
    ),
    passkeyAttestation: await signPasskeyAttestation(canaryKey, {
      userId: getUserId(),
      credentialId: plan.credentialId,
      passkeyEcdhPublicKey,
      passkeyMlkemPublicKey,
    }),
    passkeyContinuity:
      plan.mode === 'new'
        ? await sealPasskeyContinuity(dek0, plan.publicKeys.continuityKey, getUserId(), plan.credentialId)
        : undefined,
  }
}

/**
 * Re-anchor whatever passkey slot the account has: none stays none, and a stored
 * slot is re-wrapped to its SAME public keys — but only after its attestation
 * verifies against `canaryKey`, exactly as `readStoredRecoveryPlan` guards the
 * recovery slot. A substituted slot fails closed rather than receiving the AK.
 */
const readStoredPasskeyPlan = async (httpClient: HttpClient, canaryKey: CryptoKey): Promise<PasskeyPlan> => {
  const assertCurrent = captureEncryptionOperation()
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (!metadata.passkey_credential_id) {
    return { mode: 'none' }
  }
  if (!metadata.passkey_ecdh_public_key || !metadata.passkey_mlkem_public_key || !metadata.passkey_attestation) {
    throw new PasskeyAnchorError()
  }
  const { verifyPasskeyAttestation } = await loadCanary()
  const verified = await verifyPasskeyAttestation(canaryKey, metadata.passkey_attestation, {
    userId: getUserId(),
    credentialId: metadata.passkey_credential_id,
    passkeyEcdhPublicKey: metadata.passkey_ecdh_public_key,
    passkeyMlkemPublicKey: metadata.passkey_mlkem_public_key,
  })
  if (!verified) {
    assertCurrent()
    await throwIfRotatedElsewhere(httpClient, metadata.key_version)
    throw new PasskeyAnchorError()
  }
  // The signature proves who wrote the keys, not that they're usable. Unusable
  // keys fail as an anchor error too, so revocation drops the slot instead of
  // failing at the wrap.
  const publicKeys = await importSlotPublicKeys(metadata.passkey_ecdh_public_key, metadata.passkey_mlkem_public_key)
  if (!publicKeys) {
    throw new PasskeyAnchorError()
  }
  return { mode: 'keep', credentialId: metadata.passkey_credential_id, publicKeys }
}

/**
 * A slot signed by a newer epoch than ours means another device rotated since we
 * read our canary key, not that the slot is bad. Refresh and let the caller retry,
 * instead of telling the user to remove a working passkey.
 */
const throwIfRotatedElsewhere = async (httpClient: HttpClient, serverKeyVersion: number): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const localKeyVersion = await getKeyVersion()
  if (localKeyVersion === null || serverKeyVersion <= localKeyVersion) {
    return
  }
  assertCurrent()
  await refreshAKForRotation(httpClient)
  throw new RotationStaleError()
}

/** Import a slot's public keys, or null when either can't be used to wrap the AK. */
const importSlotPublicKeys = async (ecdh: string, mlkem: string): Promise<RecoveryPublicKeys | null> => {
  try {
    const mlkemPublicKey = importMlKemPublicKey(mlkem)
    return isUsableMlKemPublicKey(mlkemPublicKey)
      ? { ecdhPublicKey: await importPublicKey(ecdh), mlkemPublicKey }
      : null
  } catch {
    return null
  }
}

// =============================================================================
// Detecting step — register device and store key pair
// =============================================================================

/**
 * Register this device with the server and store the key pair.
 * Idempotent: reuses existing key pair from IndexedDB if present.
 * Returns the registration response so the caller can determine first vs additional device.
 */
const registerThisDevice = async (httpClient: HttpClient): Promise<RegisterDeviceResponse> => {
  const assertCurrent = captureEncryptionOperation()
  const keyPair = await getOrCreateKeyPair()

  const publicKeyBase64 = await exportPublicKey(keyPair.ecdhPublicKey)
  const mlkemPublicKeyBase64 = exportMlKemPublicKey(keyPair.mlkemPublicKey)
  const deviceId = getDeviceId()

  assertCurrent()
  return registerDevice(httpClient, {
    deviceId,
    publicKey: publicKeyBase64,
    mlkemPublicKey: mlkemPublicKeyBase64,
    name: getDeviceDisplayName(),
  })
}

// =============================================================================
// Device–session binding (THU-873)
// =============================================================================

/** Bearer token of the last successfully bound session — dedupes repeat calls. */
let lastBoundToken: string | null = null

/** The handshake in flight, so concurrent callers share it instead of racing two challenges. */
let inflightBind: { token: string | null; promise: Promise<void> } | null = null

/**
 * Prove to the backend that this session belongs to THIS device, so every trust
 * route can resolve its caller from `session.deviceId` instead of the
 * client-set `X-Device-ID` header.
 *
 * Needed because a session is linked at first registration only: when a session
 * expires, the client keeps its keys and device id and re-authenticates, and
 * that new session is bound to nothing. Without this it would be refused by
 * every keyring, challenge and rotation route.
 *
 * The server seals a nonce to this device's registered ECDH public key; opening
 * it requires the non-extractable private key in IndexedDB, which is exactly
 * the thing no other session — and no revoked device — can supply for us.
 *
 * No-ops when this device holds no key pair: it has never registered, so there
 * is nothing to bind and registration will link the session anyway.
 */
export const ensureSessionBound = async (httpClient: HttpClient): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const keyPair = await getKeyPair()
  if (!keyPair) {
    return
  }
  // One handshake per credential. Keyed on the bearer because that IS the
  // session: a re-authentication produces a new token and therefore a new,
  // unbound session, which must be bound again.
  const token = getAuthToken()
  // Signed out: there is no session to bind. SSO authenticates with a cookie, so it binds without a token.
  if ((!token && !isSsoMode()) || (token && token === lastBoundToken)) {
    return
  }
  if (inflightBind?.token === token) {
    return inflightBind.promise
  }
  const bind = async () => {
    const { sealed } = await fetchBindChallenge(httpClient)
    const nonce = await openBindNonce(keyPair.ecdhPrivateKey, sealed)
    assertCurrent()
    await bindSession(httpClient, { deviceId: getDeviceId(), nonce })
    assertCurrent()
    lastBoundToken = token
  }
  const entry = { token, promise: bind() }
  inflightBind = entry
  try {
    await entry.promise
  } finally {
    if (inflightBind === entry) {
      inflightBind = null
    }
  }
}

// =============================================================================
// Keyring staging + AK refresh (consumed by the key-request responder, Track C)
// =============================================================================

/** Fetched keyring + pointers, written to IndexedDB as one unit. */
type FetchedKeyring = {
  keys: Array<{ key_id: KeyId; wrapped_key: string }>
  primaryKeyId: KeyId
  keyVersion: number
}

/** Fetch the keyring and its pointers as one snapshot. */
const fetchKeyring = async (httpClient: HttpClient): Promise<FetchedKeyring> => {
  const [{ keys }, metadata] = await Promise.all([fetchWrappedKeys(httpClient), fetchEncryptionMetadata(httpClient)])
  return { keys, primaryKeyId: metadata.primary_key_id, keyVersion: metadata.key_version }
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
  const [ak, wrapped] = await Promise.all([getAK(), getDEK(initialKeyId)])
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
  const assertCurrent = captureEncryptionOperation()
  const anchor = await getKeyringAnchor()
  if (anchor?.version === anchorVersion) {
    return
  }
  const dek0 = await localDek0()
  if (!dek0) {
    return
  }
  const mintedAnchor = await mintKeyringAnchor(dek0)
  assertCurrent()
  await storeKeyringAnchor(mintedAnchor)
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
  await storeAK(ak, sealed)
  dropCachedPrimary()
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
  const floor = (await getAKKeyVersion()) ?? 0
  const primaryKeyId = await getPrimaryKeyId()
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
  const anchor = await getKeyringAnchor()
  if (!anchor) {
    if (await getAK()) {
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
const acceptCandidateAK = async (httpClient: HttpClient, candidate: OpenedAkEnvelope): Promise<FetchedKeyring> => {
  const assertCurrent = captureEncryptionOperation()
  await reconcileKeyringAnchor()
  const keyring = await fetchKeyring(httpClient)
  try {
    await assertCandidateAKIsOurs(candidate, keyring)
  } catch (err) {
    if (err instanceof AKAnchorError) {
      console.error(`[e2ee] refused an inbound account key (${err.reason}) — keeping the keys already in force`)
      trackError(createHandleError('AK_ANCHOR_REFUSED', `Refused an inbound account key: ${err.reason}`, err))
    }
    throw err
  }
  assertCurrent()
  await publishAK(candidate.ak, candidate)
  return keyring
}

/** Unwrap an AK envelope with this device's transport keys — key + sealed pointer. */
const unwrapEnvelopeAK = async (wrappedCK: string): Promise<OpenedAkEnvelope> => {
  const keyPair = await getKeyPair()
  if (!keyPair) {
    throw new Error('Key pair not found in IndexedDB')
  }
  return unwrapAK(wrappedCK, keyPair.ecdhPrivateKey, keyPair.mlkemSecretKey)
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
const adoptEnvelopeAK = async (httpClient: HttpClient): Promise<{ keyring: FetchedKeyring; primaryKeyId: KeyId }> => {
  const assertCurrent = captureEncryptionOperation()
  const { wrappedCK, attestation } = await fetchMyEnvelope(httpClient)
  const envelope = await unwrapEnvelopeAK(wrappedCK)
  await assertFirstEnvelopeRecipient(httpClient, envelope.ak, attestation)
  assertCurrent()
  const keyring = await acceptCandidateAK(httpClient, envelope)
  return { keyring, primaryKeyId: envelope.primaryKeyId }
}

/** Authenticate the first envelope's recipient before any key state becomes durable. */
const assertFirstEnvelopeRecipient = async (
  httpClient: HttpClient,
  ak: CryptoKey,
  attestation: string | null,
): Promise<void> => {
  if (await getAK()) {
    return
  }
  const keyPair = await getKeyPair()
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (!keyPair || !attestation || !metadata.canary_iv || !metadata.canary_ctext) {
    throw new DeviceApprovalError('recipient-unverified')
  }
  const { unwrapCanaryKey, verifyDeviceAttestation } = await loadCanary()
  try {
    const canaryKey = await unwrapCanaryKey(ak, getUserId(), metadata.canary_iv, metadata.canary_ctext)
    if (
      await verifyDeviceAttestation(canaryKey, attestation, {
        userId: getUserId(),
        deviceId: getDeviceId(),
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
  const ak = await getAK()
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
  const assertCurrent = captureEncryptionOperation()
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
  await stageWrappedDEKs(keyring.keys.map((key) => ({ keyId: key.key_id, wrappedKey: key.wrapped_key })))
  // Mirror the server's keyring rather than accumulating a superset of it: a
  // key_id that is gone server-side would otherwise keep a stale wrapped blob
  // here forever, which resolves to a permanent `unwrap-failed` (THU-871).
  assertCurrent()
  await pruneStagedDEKs(keyring.keys.map((key) => key.key_id))
  // A non-mintable id is a steer — most sharply onto the decrypt-only `"v1"`
  // slot (THU-876) — even when it arrives sealed by an honest writer's bug.
  // Refuse it and keep the primary already in force, rather than rejecting the
  // whole keyring: the DEKs above are legitimate and needed for reads, so
  // failing here would turn a steer into a read outage.
  const pointerAdopted = adoptedPrimaryKeyId !== undefined && isMintableKeyId(adoptedPrimaryKeyId)
  if (pointerAdopted) {
    assertCurrent()
    await storePrimaryKeyId(adoptedPrimaryKeyId)
  } else if (adoptedPrimaryKeyId !== undefined) {
    console.error(`[e2ee] refused a non-mintable primary key_id from the adopted envelope: '${adoptedPrimaryKeyId}'`)
  }
  assertCurrent()
  await storeKeyVersion(keyring.keyVersion)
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
    invalidateAdoptedKeyring()
  } else {
    assertCurrent()
    invalidateKeyringCache()
  }
}

/**
 * Stage the full server-side keyring into IndexedDB for the SharedWorker: fetch
 * every wrapped DEK (including the `"v1"` slot), refresh the primary key_id +
 * key_version from metadata, and invalidate the codec caches so encoders pick
 * up the new state.
 *
 * INVARIANT: never leave IndexedDB holding DEKs the stored AK cannot unwrap.
 * The server wraps every DEK under the CURRENT AK, so staging blindly onto a
 * device whose AK was rotated elsewhere produces a keyring that opens nothing —
 * every decode then fails open to raw ciphertext until something escalates to
 * `unwrap-failed`. Probing the primary before the write and adopting the
 * rotated AK first keeps the two halves consistent by construction.
 *
 * Track F wires the responder's zero-arg `stageKeyring: () => Promise<void>`
 * with `() => stageKeyring(client)`.
 */
const stageKeyring = async (httpClient: HttpClient): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const keyring = await fetchKeyring(httpClient)
  // The fast path also requires a local pointer: the pointer's only trusted
  // source is the AK envelope (THU-890), so a device that somehow lost its
  // pointer alone must re-adopt to restore it — never take the metadata value.
  if ((await getPrimaryKeyId()) !== null && (await keyringUnwrapsUnderLocalAK(keyring))) {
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
const refreshAK = async (httpClient: HttpClient): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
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
const refreshAKForRotation = async (httpClient: HttpClient): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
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

// =============================================================================
// Flow C — First device setup
// =============================================================================

/**
 * Complete first device setup: generate a random AK, mint DEK '0', create the
 * canary + signing keypair, wrap the AK for this device AND for the recovery
 * phrase's virtual device, and store everything on the server in one atomic
 * bootstrap envelope. Returns the 24-word recovery key. Must be called after
 * `registerThisDevice` (key pair already in IndexedDB).
 */
const completeFirstDeviceSetup = async (httpClient: HttpClient): Promise<string> => {
  const assertCurrent = captureEncryptionOperation()
  const keyPair = await getKeyPair()
  if (!keyPair) {
    throw new Error('Key pair not found — call registerThisDevice first')
  }

  const recovery = await mintRecoveryPlan()
  // Random, not phrase-derived: the phrase is a virtual device that receives its
  // own envelope, so the AK can later rotate without invalidating it.
  // Extractable only transiently — it must be wrapped into the two envelopes.
  const extractableAK = await generateAK(true)

  const { wrappedKey, dek: dek0 } = await mintDEK(extractableAK, initialKeyId)
  // Anchored to the AK, not DEK "0" (THU-872) — `canaryKey` is the unwrap of the
  // exact bytes being posted, so the published signing key is correct by
  // construction (the pre-submit round-trip check).
  const { mintCanary, deriveSigningKeyPair } = await loadCanary()
  const { canaryIv, canaryCtext, canaryKey } = await mintCanary(extractableAK, getUserId())
  const { publicKeySpki } = await deriveSigningKeyPair(canaryKey)

  // A new account starts at key_version 1, the server's column default.
  const wrappedCK = await wrapAK(extractableAK, keyPair.ecdhPublicKey, keyPair.mlkemPublicKey, initialKeyId, 1)
  const recoverySlot = await buildRecoverySlot(extractableAK, recovery, canaryKey, initialKeyId, 1, dek0)
  const ak = await reimportAsNonExtractable(extractableAK)
  // Built before the recovery phrase is marked pending: a misconfigured pin
  // throws here, and must not leave a phrase owed for an account never created.
  const orgEnvelope = await buildOrgEnvelope(extractableAK, getUserId())

  // Marked BEFORE the request, not after it. A lost response is not a failed
  // request: the server may have committed and anchored recovery to this phrase,
  // which then exists only in a local variable this throw discards — leaving an
  // account whose recovery slot nobody can open, with nothing recording that a
  // phrase is owed. Setting it first costs at most one unnecessary prompt when
  // the call really did fail before committing, which is the right way round.
  assertCurrent()
  markRecoveryPhrasePending()

  // Self-signed: this device minted the AK and the canary, and its own public
  // keys are the ones being attested, so there is nothing here the server could
  // have substituted. Every later recipient's attestation chains from an epoch
  // that starts with this one.
  const { signDeviceAttestation } = await loadCanary()
  const bootstrapAttestation = await signDeviceAttestation(canaryKey, {
    userId: getUserId(),
    deviceId: getDeviceId(),
    ecdhPublicKey: await exportPublicKey(keyPair.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
  })

  assertCurrent()
  await storeEnvelope(httpClient, {
    deviceId: getDeviceId(),
    wrappedCK,
    attestation: bootstrapAttestation,
    canaryIv,
    canaryCtext,
    signingPublicKey: publicKeySpki,
    kdfSalt: recovery.kdfSalt,
    wrappedKeys: [{ keyId: initialKeyId, wrappedKey }],
    ...recoverySlot,
    orgEnvelope,
  })

  // AK stored LAST, so a crash mid-sequence leaves no AK rather than an AK with
  // a half-written keyring. Local to bootstrap — recovery and the rotations
  // (`recoverWithKey`, `runAKRotation`, `followToV2`) deliberately store the AK
  // first and stage the keyring after it, because they re-anchor under a key the
  // device has already verified. So "AK present ⇒ keyring complete" is NOT an
  // account-wide invariant, and `hasStagedAK` does not rely on it being one: it
  // arms the quarantine, and an AK with an incomplete keyring makes `codec.encode`
  // fail CLOSED, which is the safe side of that window.
  assertCurrent()
  await storeDEK(initialKeyId, wrappedKey)
  assertCurrent()
  await storeKeyVersion(1)
  assertCurrent()
  await publishAK(ak, { keyVersion: 1, primaryKeyId: initialKeyId })
  // Witness DEK "0" now, from an AK this device generated itself — the most
  // trustworthy moment that will ever exist on this account. Waiting for the
  // first `stageKeyring` would leave a window in which an adoption could be
  // driven before any witness exists.
  assertCurrent()
  await reconcileKeyringAnchor()
  assertCurrent()
  invalidateKeyringCache()

  return recovery.recoveryPhrase
}

// =============================================================================
// Flow D (trusted device) — Approve / deny / revoke / node-id
// =============================================================================

/** Compute the pending device's confirmation from local keys, never a served device row. */
export const getThisDeviceApprovalFingerprint = async (): Promise<string> =>
  createDeviceApprovalFingerprint(await getThisDeviceAnchor())

/** New device: the approval-code context for one session, from local keys only (like the fingerprint). */
export const getThisDeviceApprovalCodeContext = async (sessionId: string): Promise<string> =>
  createApprovalCodeContext(await getThisDeviceAnchor(), sessionId)

/** This device's account, id and public keys, read from local storage only: never the server's copy. */
const getThisDeviceAnchor = async (): Promise<DeviceAnchor> => {
  const keyPair = await getKeyPair()
  if (!keyPair) {
    throw new Error('Key pair not found in IndexedDB')
  }
  return {
    userId: getUserId(),
    deviceId: getDeviceId(),
    ecdhPublicKey: await exportPublicKey(keyPair.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
  }
}

/**
 * Trusted device: the code for the pending device's keys as the dialog snapshotted them, with this
 * device as the challenger, or null when the reveal does not open the commitment.
 */
export const deriveCodeForPendingDevice = (
  device: { id: string; publicKey: string; mlkemPublicKey: string },
  attempt: Omit<ApprovalCodeConfirmation, 'code'>,
): Promise<string | null> =>
  deriveVerifiedApprovalCode(
    {
      userId: getUserId(),
      deviceId: device.id,
      ecdhPublicKey: device.publicKey,
      mlkemPublicKey: device.mlkemPublicKey,
    },
    attempt,
    getDeviceId(),
  )

/** How the user confirmed the recipient: the typed fingerprint, or the approval code they picked. */
export type DeviceApprovalConfirmation =
  | { kind: 'fingerprint'; fingerprint: string }
  | ({ kind: 'code' } & ApprovalCodeConfirmation)

/**
 * Approve a captured recipient after the user confirmed it (fingerprint or approval code). Verify
 * this device's served AK against the local witness, then rewrap its envelope for that recipient.
 * The stored non-extractable AK is never exported. An 'approve' proof gates the POST.
 */
const approveDevice = async (
  httpClient: HttpClient,
  pendingDeviceId: string,
  pendingEcdhPublicKeyBase64: string,
  pendingMlkemPublicKeyBase64: string,
  confirmation: DeviceApprovalConfirmation,
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  await assertAKVerified()
  const anchor = {
    userId: getUserId(),
    deviceId: pendingDeviceId,
    ecdhPublicKey: pendingEcdhPublicKeyBase64,
    mlkemPublicKey: pendingMlkemPublicKeyBase64,
  }
  if (
    confirmation.kind === 'fingerprint' &&
    !(await matchesDeviceApprovalFingerprint(anchor, confirmation.fingerprint))
  ) {
    throw new DeviceApprovalError('fingerprint-mismatch')
  }
  // The code binds our own device id as the challenger, so it is read locally, never from the attempt.
  if (confirmation.kind === 'code' && !(await matchesApprovalCode(anchor, confirmation, getDeviceId()))) {
    throw new DeviceApprovalError('code-mismatch')
  }
  const keyPair = await getKeyPair()
  if (!keyPair) {
    throw new Error('Key pair not found in IndexedDB')
  }

  assertCurrent()
  const [{ wrappedCK: myWrappedCK }, proof] = await Promise.all([
    fetchMyEnvelope(httpClient),
    buildProof(httpClient, 'approve'),
  ])
  const pendingEcdhPub = await importPublicKey(pendingEcdhPublicKeyBase64)
  const pendingMlkemPub = importMlKemPublicKey(pendingMlkemPublicKeyBase64)
  assertCurrent()
  await reconcileKeyringAnchor()
  const candidate = await unwrapAK(myWrappedCK, keyPair.ecdhPrivateKey, keyPair.mlkemSecretKey)
  await assertCandidateAKIsOurs(candidate, await fetchKeyring(httpClient))
  const wrappedCK = await rewrapAK(
    myWrappedCK,
    keyPair.ecdhPrivateKey,
    keyPair.mlkemSecretKey,
    pendingEcdhPub,
    pendingMlkemPub,
  )

  const { signDeviceAttestation } = await loadCanary()
  assertCurrent()
  const attestation = await signDeviceAttestation(await getCanaryKey(httpClient), anchor)

  assertCurrent()
  await storeEnvelope(httpClient, { deviceId: pendingDeviceId, wrappedCK, attestation, proof })
}

/** Deny a pending device, gated by a 'deny' challenge proof. */
const denyDeviceWithProof = async (httpClient: HttpClient, deviceId: string): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const proof = await buildProof(httpClient, 'deny')
  assertCurrent()
  await denyDeviceApi(httpClient, deviceId, proof)
}

/**
 * Bind a device to an iroh P2P endpoint identity (node_id), gated by an
 * 'approve' challenge proof (challengeOperations has no dedicated 'node-id'
 * op — attesting a device is a trusted-device admin action); the node_id then
 * syncs down via PowerSync.
 */
const setDeviceNodeIdWithProof = async (httpClient: HttpClient, deviceId: string, nodeId: string): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const proof = await buildProof(httpClient, 'approve')
  assertCurrent()
  await setDeviceNodeIdApi(httpClient, deviceId, nodeId, proof)
}

/**
 * Build the revoke proof, honoring the pre-E2EE fallback: no encryption
 * metadata (404) or a v1 leftover (NULL signing_public_key) → no proof needed
 * (the backend skips verification for those accounts).
 */
const buildRevokeProof = async (httpClient: HttpClient, canaryKey?: CryptoKey): Promise<ChallengeProof | undefined> => {
  const assertCurrent = captureEncryptionOperation()
  const metadata = await fetchEncryptionMetadata(httpClient).catch((err: unknown) => {
    if (err instanceof HttpError && err.response.status === 404) {
      return null
    }
    throw err
  })
  if (!metadata || metadata.signing_public_key == null) {
    return undefined
  }
  assertCurrent()
  requireEncryptedSyncSupport()
  return buildProof(httpClient, 'revoke', canaryKey)
}

/**
 * Revoke a device with a 'revoke' challenge proof when E2EE v2 is active.
 * Falls back to no proof for pre-E2EE users and v1 leftovers. Note: this only
 * cuts server access — `revokeDeviceAndRotate` also locks the device out of
 * the keyring cryptographically.
 *
 * `canaryKey` is an optional pre-recovered canary key, passed by
 * `revokeDeviceAndRotate` so the whole revocation recovers it once instead of
 * once per step.
 */
const revokeDeviceWithProof = async (
  httpClient: HttpClient,
  deviceId: string,
  canaryKey?: CryptoKey,
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const proof = await buildRevokeProof(httpClient, canaryKey).catch((err: unknown) => {
    trackError(
      createHandleError('CANARY_EXTRACTION_FAILED', 'Failed to build challenge proof during device revocation', err),
    )
    throw err
  })
  assertCurrent()
  await revokeDeviceApi(httpClient, deviceId, proof)
}

// =============================================================================
// Flow D (new device) — Check approval and unwrap AK
// =============================================================================

/**
 * Check if this device has been approved (envelope exists) and unwrap the AK.
 * On success also stages the full DEK keyring + primary key_id for the worker.
 * Returns true if the AK was unwrapped and stored, false if not yet approved.
 */
const checkApprovalAndUnwrap = async (httpClient: HttpClient): Promise<boolean> => {
  const assertCurrent = captureEncryptionOperation()
  // The 404 catch is scoped to the ENVELOPE fetch alone. A single try/catch
  // around the whole body would also read a 404 from the keyring or metadata
  // route as "this device is not approved yet" and poll forever.
  const envelope = await fetchMyEnvelope(httpClient).catch((err: unknown) => {
    if (err instanceof HttpError && err.response.status === 404) {
      return null
    }
    throw err
  })
  if (!envelope) {
    return false
  }

  const opened = await unwrapEnvelopeAK(envelope.wrappedCK)
  await assertFirstEnvelopeRecipient(httpClient, opened.ak, envelope.attestation)
  assertCurrent()
  const keyring = await acceptCandidateAK(httpClient, opened)
  assertCurrent()
  await applyKeyring(keyring, opened.primaryKeyId)
  return true
}

// =============================================================================
// Flow E — Recover with recovery key
// =============================================================================

/**
 * Recover encryption access using the 24-word recovery key: re-derive the
 * recovery keypair (seed + server kdf_salt), open the recovery envelope to get
 * the AK, check that its DEK '0' is the one the phrase's continuity seal vouches
 * for, verify the canary, then self-approve this device with a challenge proof
 * (pending devices may fetch wrapped keys and challenges — the signature is the
 * gate).
 *
 * On an account still on scheme 1 the phrase is a v1 phrase, so this device
 * migrates the account instead (see `recoverV1WithPhrase`).
 */
const recoverWithKey = async (
  httpClient: HttpClient,
  recoveryPhrase: string,
  opts: { stepUpOtp?: string } = {},
): Promise<RecoverResult> => {
  const assertCurrent = captureEncryptionOperation()
  const { decodeRecoveryKey, deriveRecoveryKeyPairFromSeed, kdfSaltRequiresContinuity, recoveryContinuityHolds } =
    await loadRecoveryKey()
  const seed = decodeRecoveryKey(recoveryPhrase)

  const metadata = await fetchEncryptionMetadata(httpClient)
  if (metadata.scheme_version === 1) {
    return recoverV1WithPhrase(httpClient, seed, metadata, opts.stepUpOtp)
  }
  // A code is only ever sent for a v1 phrase, so the account was upgraded by
  // another device while this one waited for it.
  if (opts.stepUpOtp) {
    throw new V1UpgradeRaceError()
  }
  if (
    metadata.signing_public_key == null ||
    metadata.kdf_salt == null ||
    metadata.recovery_ecdh_public_key == null ||
    metadata.recovery_mlkem_public_key == null ||
    metadata.recovery_wrapped_ak == null ||
    !metadata.canary_iv ||
    !metadata.canary_ctext
  ) {
    // A scheme-2 account whose recovery slot was never written: there is
    // nothing for a phrase to open.
    throw new ValidationError(
      'This account has not finished upgrading its encryption. Open it on a device that already has access first.',
    )
  }

  const recoveryKeyPair = await deriveRecoveryKeyPairFromSeed(seed, metadata.kdf_salt)

  // Cheap, offline wrong-phrase check: the derivation is deterministic, so a
  // correct phrase reproduces the stored public keys byte for byte. Done before
  // the registration round trip so a typo costs nothing.
  if (
    (await exportPublicKey(recoveryKeyPair.ecdhPublicKey)) !== metadata.recovery_ecdh_public_key ||
    exportMlKemPublicKey(recoveryKeyPair.mlkemPublicKey) !== metadata.recovery_mlkem_public_key
  ) {
    throw new ValidationError('Invalid recovery key')
  }

  // The salt matched the derivation above, so its continuity tag is the phrase's
  // own: a server cannot strip it to skip the seal. Untagged salts belong to
  // phrases minted before the seal existed, whose recovery stays trust-on-first-use.
  const { recovery_continuity: sealed } = metadata
  const sealCheck: SealCheck | undefined = kdfSaltRequiresContinuity(metadata.kdf_salt)
    ? {
        dek0MatchesSeal: (dek0) => recoveryContinuityHolds(sealed, dek0, recoveryKeyPair.continuityKey, getUserId()),
        refusal: () => new RecoveryContinuityError(),
      }
    : undefined

  assertCurrent()
  await selfApproveWithVirtualDevice(httpClient, {
    wrappedAK: metadata.recovery_wrapped_ak,
    keyPair: recoveryKeyPair,
    canaryIv: metadata.canary_iv,
    canaryCtext: metadata.canary_ctext,
    invalidMessage: 'Invalid recovery key',
    sealCheck,
  })
  return { outcome: 'recovered' }
}

export type RecoverResult =
  | { outcome: 'recovered' }
  | { outcome: 'step-up-required' }
  | { outcome: 'migrated'; recoveryKey: string }

/**
 * Turn a v1 phrase into the CK it encodes and prove it locally against the v1
 * canary. Throws `ValidationError` for a phrase that does not open it, before
 * anything reaches the server.
 */
const proveV1Phrase = async (seed: Uint8Array, metadata: EncryptionMetadataResponse): Promise<AbsorbedLegacyCK> => {
  // An established device is never driven back onto the v1 path, whatever
  // `scheme_version` the server reports.
  if (await getAK()) {
    throw new Error('This device already holds an account key; it cannot recover a v1 account')
  }
  if (
    metadata.signing_public_key != null ||
    metadata.recovery_wrapped_ak != null ||
    !metadata.canary_iv ||
    !metadata.canary_ctext
  ) {
    throw new Error('Encryption metadata does not describe a v1 account')
  }
  const { importLegacyRecoveryKey } = await loadRecoveryKey()
  const legacyCK = await importLegacyRecoveryKey(seed)
  const { recoverCanarySecretV1 } = await loadCanary()
  const possessionProof = await recoverCanarySecretV1(legacyCK, metadata.canary_iv, metadata.canary_ctext)
  if (!possessionProof) {
    throw new ValidationError('Invalid recovery key')
  }
  return { legacyCK, possessionProof }
}

/**
 * Ask the server to email the step-up code a v1-phrase recovery needs. The
 * request carries the possession proof, which the server checks before it emails
 * the owner, so a session without the v1 canary secret cannot trigger one.
 */
const requestV1RecoveryCode = async (httpClient: HttpClient, recoveryPhrase: string): Promise<void> => {
  const { decodeRecoveryKey } = await loadRecoveryKey()
  const seed = decodeRecoveryKey(recoveryPhrase)
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (metadata.scheme_version !== 1) {
    throw new V1UpgradeRaceError()
  }
  const { possessionProof } = await proveV1Phrase(seed, metadata)
  await postStepUpRequest(httpClient, { possessionProof })
}

/**
 * Recover a scheme-1 account from its v1 phrase, which BIP-39-encodes the raw
 * CK. This device proves the CK against the v1 canary and runs the migration
 * itself, ending trusted with a new phrase.
 *
 * The server cannot tell the CK from the possession proof alone: the canary
 * secret is static and v1 clients sent it in plain. So the upgrade from this
 * untrusted device also needs an emailed step-up code. Without one, this checks
 * the phrase locally and returns `step-up-required` with nothing written, so a
 * wrong phrase never sends an email.
 *
 * The CK comes from the user, not from a server-offered envelope, so the
 * `assertCandidateCKIsOurs` check that guards the migrator does not apply:
 * opening the canary already proves the phrase.
 */
const recoverV1WithPhrase = async (
  httpClient: HttpClient,
  seed: Uint8Array,
  metadata: EncryptionMetadataResponse,
  stepUpOtp: string | undefined,
): Promise<RecoverResult> => {
  const assertCurrent = captureEncryptionOperation()
  const { legacyCK, possessionProof } = await proveV1Phrase(seed, metadata)
  if (!stepUpOtp) {
    return { outcome: 'step-up-required' }
  }

  // Re-register as pending (a cancel may have withdrawn the row) and make sure
  // this session is bound, which the challenge and upgrade routes require.
  assertCurrent()
  const keyPair = await getOrCreateKeyPair()
  assertCurrent()
  await registerDevice(httpClient, {
    deviceId: getDeviceId(),
    publicKey: await exportPublicKey(keyPair.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
    name: getDeviceDisplayName(),
  })
  assertCurrent()
  await ensureSessionBound(httpClient)

  assertCurrent()
  const committed = await commitV2Upgrade(httpClient, keyPair, {
    legacyCK,
    possessionProof,
    stepUpOtp,
    anchor: 'mint',
  })
  if (committed.outcome === 'lost-race') {
    throw new V1UpgradeRaceError()
  }
  return committed
}

/**
 * Unlock sync on this device with the account's passkey — Flow E with the
 * passkey's PRF output in place of the phrase. Same ladder: re-derive the
 * passkey keypair, check it matches the stored slot, open the slot to get the AK,
 * verify it against the canary, then self-approve.
 */
const unlockWithPasskey = async (
  httpClient: HttpClient,
  { credentialId, prfOutput }: { credentialId: string; prfOutput: Uint8Array },
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (
    metadata.passkey_credential_id !== credentialId ||
    metadata.passkey_ecdh_public_key == null ||
    metadata.passkey_mlkem_public_key == null ||
    metadata.passkey_wrapped_ak == null ||
    !metadata.canary_iv ||
    !metadata.canary_ctext
  ) {
    throw new ValidationError('This passkey cannot unlock sync for this account.')
  }

  // The slot's format is read from its keys, never from a server field: only the
  // passkey's own PRF output derives either set, so a sealed slot cannot be
  // passed off as a legacy one to skip its seal.
  const { derivePasskeyKeyPair, deriveSealedPasskeyKeyPair, passkeyContinuityHolds } = await loadPasskeyKey()
  const servesKeysOf = async (keyPair: StoredKeyPair) =>
    (await exportPublicKey(keyPair.ecdhPublicKey)) === metadata.passkey_ecdh_public_key &&
    exportMlKemPublicKey(keyPair.mlkemPublicKey) === metadata.passkey_mlkem_public_key
  const sealedKeyPair = await deriveSealedPasskeyKeyPair(prfOutput)
  const legacyKeyPair = (await servesKeysOf(sealedKeyPair)) ? null : await derivePasskeyKeyPair(prfOutput)
  if (legacyKeyPair && !(await servesKeysOf(legacyKeyPair))) {
    throw new ValidationError('This passkey cannot unlock sync for this account.')
  }
  // A legacy slot never carries a seal; one that does was not written by a client.
  if (legacyKeyPair && metadata.passkey_continuity != null) {
    throw new PasskeyContinuityError()
  }
  const { passkey_continuity: sealed } = metadata
  const sealCheck: SealCheck | undefined = legacyKeyPair
    ? undefined
    : {
        dek0MatchesSeal: (dek0) =>
          passkeyContinuityHolds(sealed, dek0, sealedKeyPair.continuityKey, getUserId(), credentialId),
        refusal: () => new PasskeyContinuityError(),
      }

  assertCurrent()
  await selfApproveWithVirtualDevice(httpClient, {
    wrappedAK: metadata.passkey_wrapped_ak,
    keyPair: legacyKeyPair ?? sealedKeyPair,
    canaryIv: metadata.canary_iv,
    canaryCtext: metadata.canary_ctext,
    invalidMessage: 'This passkey cannot unlock sync for this account.',
    sealCheck,
  })
}

/**
 * How a virtual device proves the AK it opened is the account's own: its
 * continuity seal must vouch for the DEK '0' that AK unwraps. `refusal` is the
 * error a failed check throws. Without a check the unlock is trust-on-first-use
 * and the device is marked unverified.
 */
type SealCheck = { dek0MatchesSeal: (dek0: CryptoKey) => Promise<boolean>; refusal: () => Error }

/**
 * The tail every virtual device shares once its keypair is re-derived and
 * matched against the stored public keys: open the slot to get the AK, verify it
 * against DEK '0' and the canary, then self-approve this device with a challenge
 * proof (pending devices may fetch wrapped keys and challenges — the signature
 * is the gate).
 *
 * `sealCheck` is the virtual device's continuity check. When present, a DEK '0'
 * it rejects stops the flow before anything is trusted or stored. When absent
 * (a phrase minted before the seal, a legacy passkey slot), the adopted AK is
 * marked unverified so this device never extends trust in it.
 */
const selfApproveWithVirtualDevice = async (
  httpClient: HttpClient,
  {
    wrappedAK,
    keyPair: virtualKeyPair,
    canaryIv,
    canaryCtext,
    invalidMessage,
    sealCheck,
  }: {
    wrappedAK: string
    keyPair: StoredKeyPair
    canaryIv: string
    canaryCtext: string
    invalidMessage: string
    sealCheck?: SealCheck
  },
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  const opened = await unwrapAK(wrappedAK, virtualKeyPair.ecdhPrivateKey, virtualKeyPair.mlkemSecretKey)
  const { ak } = opened
  // Not gated by the witness (see below), but an established device still never
  // moves back to an older epoch: a replayed slot opens with the same phrase.
  await assertNotOlderEpoch(opened)

  // Register first: the keys/challenge endpoints require a registered
  // (pending is fine) caller device.
  assertCurrent()
  const keyPair = await getOrCreateKeyPair()
  const publicKeyBase64 = await exportPublicKey(keyPair.ecdhPublicKey)
  const mlkemPublicKeyBase64 = exportMlKemPublicKey(keyPair.mlkemPublicKey)
  const deviceId = getDeviceId()

  assertCurrent()
  await registerDevice(httpClient, {
    deviceId,
    publicKey: publicKeyBase64,
    mlkemPublicKey: mlkemPublicKeyBase64,
    name: getDeviceDisplayName(),
  })

  // Verify the recovered AK against the account: unwrap DEK '0' and decrypt the
  // canary. Catches a slot that no longer matches the live keyring.
  const { wrapped_key: wrappedDEK0 } = await fetchWrappedKey(httpClient, initialKeyId)
  const dek0 = await unwrapDEK(wrappedDEK0, ak, initialKeyId).catch(() => null)
  if (!dek0) {
    throw new ValidationError(invalidMessage)
  }
  // The AK, DEK '0' and canary all come from the server, which can mint a
  // matching set and wrap its AK to the slot's public keys. Only the virtual
  // device's continuity seal is outside its reach.
  if (sealCheck && !(await sealCheck.dek0MatchesSeal(dek0))) {
    throw sealCheck.refusal()
  }
  // The canary is wrapped under the CURRENT AK, so a slot that no longer
  // matches the live epoch fails to open it. DEK '0' is unwrapped
  // separately, ONLY for the keyring witness below — the two paths share no
  // variable.
  const { unwrapCanaryKey } = await loadCanary()
  const canaryKey = await unwrapCanaryKey(ak, getUserId(), canaryIv, canaryCtext).catch(() => null)
  if (!canaryKey) {
    throw new ValidationError(invalidMessage)
  }

  // Self-approve: re-wrap the slot's envelope for our own keys (the stored AK
  // stays non-extractable) and prove key possession.
  const wrappedCK = await rewrapAK(
    wrappedAK,
    virtualKeyPair.ecdhPrivateKey,
    virtualKeyPair.mlkemSecretKey,
    keyPair.ecdhPublicKey,
    keyPair.mlkemPublicKey,
  )
  assertCurrent()
  const proof = await buildProof(httpClient, 'approve', canaryKey)
  // Self-attested, like bootstrap: the keys being signed are this device's own,
  // so the server had no hand in them. The canary key comes from the AK the
  // slot just opened, which is what makes the signature current.
  const { signDeviceAttestation } = await loadCanary()
  const attestation = await signDeviceAttestation(canaryKey, {
    userId: getUserId(),
    deviceId,
    ecdhPublicKey: await exportPublicKey(keyPair.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
  })
  // Marked before the envelope POST, which is the remote commit: if its response
  // is lost, a restart adopts the committed envelope like an approval, and only
  // this marker still says the key was never checked.
  if (!sealCheck) {
    assertCurrent()
    await markAKUnverified()
  }
  assertCurrent()
  await storeEnvelope(httpClient, { deviceId, wrappedCK, attestation, proof })

  // DELIBERATELY NOT gated by the DEK "0" witness check: the phrase is the
  // account's break-glass, and one the thing it rescues you from can disable is
  // not a break-glass. A device re-established from the phrase must be able to
  // come back. The passkey slot shares this path and the same rule: it opens a
  // virtual device exactly like the phrase does.
  //
  // It re-mints the witness ONLY when this device held no AK — the fresh-device
  // and re-establishment case, where any surviving anchor is necessarily stale
  // (e.g. the previous account's, left behind because `clearLocalData` logs and
  // continues when `handleFullWipe` throws). There the continuity check above
  // already tied DEK "0" to the phrase, or, for a passkey or a phrase minted
  // before the seal existed, trust-on-first-use applies. On a device that still
  // HOLDS an AK, the witness is left alone: a passkey or unsealed phrase does not
  // authenticate the AK — `wrapAK` needs only a slot's PUBLIC halves, which the
  // server stores, so a malicious server can wrap an AK of its own to them and
  // the slot still opens it. Re-minting there would turn "talk the user into a
  // recovery" into a witness bypass.
  // An established device with a poisoned witness recovers by signing out, which
  // wipes the store outright.
  const hadLocalAK = (await getAK()) !== null
  assertCurrent()
  // Stores the pointer sealed into the slot, its only trusted source, before
  // `stageKeyring`, whose fast path never writes one.
  await publishAK(ak, opened)
  if (!hadLocalAK) {
    const mintedAnchor = await mintKeyringAnchor(dek0)
    assertCurrent()
    await storeKeyringAnchor(mintedAnchor)
  }
  assertCurrent()
  await stageKeyring(httpClient)
}

// =============================================================================
// Flow F — Rotations
// =============================================================================

/** Public keys of one trusted device, as read from the synced `devices` table. */
export type TrustedDevicePublicKeys = {
  id: string
  publicKey: string
  mlkemPublicKey: string
  /** Null for an envelope written before the column existed; the client fails closed on it. */
  attestation: string | null
}

/**
 * The recipients this rotation must cover, read from the server rather than
 * the local synced `devices` table.
 *
 * The server validates coverage against its own device rows, so deriving the set
 * from a PowerSync-replicated copy meant the two could disagree: a peer that had
 * not replicated locally yet was silently omitted, and the whole payload came
 * back a coverage error. The server list keeps rotation coverage current;
 * the rotating client separately verifies recipient attestations before wrapping.
 *
 * Devices that cannot hold an envelope (no public keys — bridges, and v1 devices
 * that never published v2 keys) are excluded by the endpoint itself, using the
 * same predicate the validator applies.
 */
const listTrustedDeviceKeys = async (httpClient: HttpClient): Promise<TrustedDevicePublicKeys[]> => {
  const { devices } = await fetchEnvelopeTargets(httpClient)
  return devices.map((device) => ({
    id: device.device_id,
    publicKey: device.public_key,
    mlkemPublicKey: device.mlkem_public_key,
    attestation: device.attestation,
  }))
}

/**
 * Wrap `ak` into a device-envelope for each trusted device, honoring exclusions.
 * `primaryKeyId` is sealed into every envelope (THU-890) — the writer always
 * knows it locally (the minted id, or its own verified pointer), so no served
 * value is ever laundered into a seal.
 */
const buildDeviceEnvelopes = async (
  ak: CryptoKey,
  trustedDevices: TrustedDevicePublicKeys[],
  primaryKeyId: KeyId,
  keyVersion: number,
  /**
   * The canary key of THIS write. Every envelope ships an attestation over its
   * recipient's id and public keys, signed with the key the NEXT rotation will
   * derive to verify it — exactly how `buildRecoverySlot` anchors the recovery
   * slot. Verification of the PREVIOUS epoch's attestations is the caller's job:
   * only a rotation has a prior epoch to check against (see `runAKRotation`).
   */
  signWith: CryptoKey,
  excludeDeviceIds: string[] = [],
): Promise<Array<{ deviceId: string; wrappedCK: string; attestation: string }>> => {
  const excluded = new Set(excludeDeviceIds)
  const { signDeviceAttestation } = await loadCanary()
  const userId = getUserId()
  const envelopes: Array<{ deviceId: string; wrappedCK: string; attestation: string }> = []
  for (const device of trustedDevices) {
    if (excluded.has(device.id)) {
      continue
    }
    const ecdhPub = await importPublicKey(device.publicKey)
    const mlkemPub = importMlKemPublicKey(device.mlkemPublicKey)
    envelopes.push({
      deviceId: device.id,
      wrappedCK: await wrapAK(ak, ecdhPub, mlkemPub, primaryKeyId, keyVersion),
      attestation: await signDeviceAttestation(signWith, {
        userId,
        deviceId: device.id,
        ecdhPublicKey: device.publicKey,
        mlkemPublicKey: device.mlkemPublicKey,
      }),
    })
  }
  return envelopes
}

/**
 * Refuse any device in the served recipient set whose attestation does not
 * verify under the OLD epoch's canary key — the key this device derived from
 * its own material, which the server cannot produce.
 *
 * Fails CLOSED on the whole rotation rather than silently dropping the offender:
 * dropping it would lock a legitimate device out of the new AK on the strength
 * of a signature check the user never saw, and an unverifiable recipient is
 * either tampering or a pre-attestation row — both of which the user should be
 * told about rather than quietly worked around.
 */
const assertDeviceAnchorsAreOurs = async (
  trustedDevices: TrustedDevicePublicKeys[],
  oldCanaryKey: CryptoKey,
  excludeDeviceIds: string[] = [],
): Promise<void> => {
  const excluded = new Set(excludeDeviceIds)
  const { verifyDeviceAttestation } = await loadCanary()
  const userId = getUserId()
  const unverified: string[] = []
  for (const device of trustedDevices) {
    if (excluded.has(device.id)) {
      continue
    }
    const ok =
      device.attestation != null &&
      (await verifyDeviceAttestation(oldCanaryKey, device.attestation, {
        userId,
        deviceId: device.id,
        ecdhPublicKey: device.publicKey,
        mlkemPublicKey: device.mlkemPublicKey,
      }))
    if (!ok) {
      unverified.push(device.id)
    }
  }
  if (unverified.length > 0) {
    console.error(`[e2ee] refusing to wrap the account key for unverified devices: ${unverified.join(', ')}`)
    throw new DeviceAnchorError(unverified)
  }
}

/**
 * Allocate the key_id for a freshly minted primary DEK: the SMALLEST canonical
 * counter not already on the live keyring.
 *
 * Smallest-unused rather than highest-plus-one, and that choice is the fix
 * (THU-871). Highest-plus-one is what a planted row could weaponise:
 *
 * - Originally the max ran over every id `parseInt` accepted, so a row labelled
 *   with 17+ digits made `max + 1 === max` and the "new" id collided with the
 *   attacker's row. The server silently kept the attacker's wrapping while
 *   moving the primary onto it, bricking every future write on the account.
 * - Filtering to `keyIdPattern` fixed the collision but left the boundary: a
 *   planted `'9'.repeat(15)` is itself grammar-valid, so `max + 1` produced a
 *   16-digit id that the server's own mint validation then rejected — blocking
 *   every revocation instead, which is the freeze this ticket also fixes.
 *
 * Picking a hole closes both, because the result is by construction an id that
 * is not on the keyring and cannot leave the grammar: a keyring holding N
 * mintable ids must leave one of the N+1 candidates `0..N` free (pigeonhole), so
 * the id stays bounded by the keyring's own size no matter what was planted. On
 * a healthy account there are no holes — rows are never deleted, so the ids are
 * `0, 1, 2, …` and this is exactly highest-plus-one. A planted id only ever
 * becomes a gap to step over.
 *
 * Ids outside the grammar are ignored entirely; they cannot alias a candidate,
 * since candidates are canonical decimal strings.
 */
const nextPrimaryKeyId = (existingKeyIds: string[]): KeyId => {
  const taken = new Set(existingKeyIds.filter(isMintableKeyId))
  return Array.from({ length: taken.size + 1 }, (_, index) => String(index)).find((keyId) => !taken.has(keyId))!
}

export type RotateAKOptions = {
  /**
   * Devices that must NOT receive a new-AK envelope even if the synced
   * `devices` table still shows them trusted (sync lag after a revocation).
   */
  excludeDeviceIds?: string[]
  /**
   * Also mint a fresh primary DEK as part of this rotation (THU-871) — set by
   * device revocation, which needs BOTH rotations: a new DEK so future writes
   * use a key the removed device never held, and a new AK to lock it out of the
   * keyring. A phrase change leaves it unset and rotates the AK alone.
   */
  mintNewPrimary?: boolean
  /** Dependency seam for the synced-devices read (tests). */
  listTrustedDevices?: () => Promise<TrustedDevicePublicKeys[]>
  /**
   * Step-up verification code (THU-875) — required by the server when this
   * rotation re-anchors the recovery slot to NEW keys (a phrase change). Silent
   * rotations reuse the stored keys and never need one.
   */
  stepUpOtp?: string
}

/**
 * Resolves the recovery anchor for one rotation. Invoked AFTER the proof is
 * built, and handed the OLD epoch's canary key so a 'keep' re-anchor can
 * verify the served anchor's attestation against local key material (THU-865).
 * A 'new' anchor mints its own keys and ignores it.
 */
type ResolveRecoveryPlan = (canaryKey: CryptoKey) => Promise<RecoveryPlan>

/** Resolves the passkey slot for one rotation, with the same OLD-epoch canary key. */
type ResolvePasskeyPlan = (canaryKey: CryptoKey) => Promise<PasskeyPlan>

/**
 * The one AK rotation (0 rows re-encrypted): generate a random new AK, re-wrap
 * EVERY DEK on the live keyring under it, re-issue an envelope for every live
 * trusted device AND for the recovery phrase's virtual device, and replace the
 * canary + signing keypair — submitted atomically via POST /encryption/rotate.
 *
 * `resolveRecovery` decides whether the phrase survives: 'keep' re-anchors to
 * the stored recovery public keys, 'new' anchors to a freshly minted phrase.
 * `resolvePasskey` does the same for the optional passkey slot, and by default
 * re-anchors whatever the account has — enrollment and removal pass their own.
 *
 * On a 4xx (stale local state, e.g. a concurrent rotation) the local AK/keyring
 * are refreshed and a retryable `RotationStaleError` is thrown.
 */
const runAKRotation = async (
  httpClient: HttpClient,
  resolveRecovery: ResolveRecoveryPlan,
  opts: RotateAKOptions,
  resolvePasskey: ResolvePasskeyPlan = (canaryKey) => readStoredPasskeyPlan(httpClient, canaryKey),
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  // Recovered once and used twice: the 'rotate' proof and the recovery-anchor
  // verification both need the OLD epoch's signing key. Deriving it from local
  // key material is what makes the anchor check server-independent.
  assertCurrent()
  const oldCanaryKey = await getCanaryKey(httpClient)

  // Proof FIRST — it must be signed with the OLD signing key, which the server
  // still holds until the rotate transaction commits.
  assertCurrent()
  const proof = await buildProof(httpClient, 'rotate', oldCanaryKey)

  const oldAK = await getAK()
  if (!oldAK) {
    throw new Error('Account key not found in IndexedDB')
  }

  assertCurrent()
  const recovery = await resolveRecovery(oldCanaryKey)
  assertCurrent()
  const passkey = await resolvePasskey(oldCanaryKey)
  // Random and machine-only — wrapping it to the recovery public keys needs no
  // private key, which is what makes a phrase-preserving rotation possible.
  const newAK = await generateAK(true)

  // Re-wrap the FULL live keyring under the new AK — re-wrapping only a subset
  // would strand the missing key_ids (esp. the `"v1"` slot) under the discarded
  // old AK (permanent data loss).
  const { keys } = await fetchWrappedKeys(httpClient)
  const { wrappedKeys, strandedKeyIds } = await rewrapKeyring(
    keys.map((key) => ({ keyId: key.key_id, wrappedKey: key.wrapped_key })),
    oldAK,
    newAK,
  )
  const dek0Wrapped = wrappedKeys.find((entry) => entry.keyId === initialKeyId)?.wrappedKey
  if (!dek0Wrapped) {
    throw new Error(`Keyring is missing key_id '${initialKeyId}' — cannot rotate`)
  }
  // DEK '0' failing to open is not a poisoned row — it is the signature of a
  // STALE local AK, since '0' always exists and is always wrapped under the
  // current AK. Refresh and let the caller retry, rather than dying here: this
  // guard runs BEFORE `postRotate`, so it never reached the 4xx branch below
  // that does the refreshing, and a stale device stayed wedged on rotate until
  // some unrelated decode failure happened to fix it (THU-871).
  // NOTE: an `AKAnchorError` from the refresh propagates instead of the
  // retryable error. That is correct — nothing should rotate under an
  // unverifiable AK — but for `revokeDeviceAndRotate` the revoke has already
  // committed by this point, so the device ends up revoked without being
  // cryptographically locked out. That half-finished state is recoverable and
  // visible: the server derives the pending set (`GET /encryption/lockout-pending`)
  // so any device can offer to finish it, and `src/settings/devices.tsx` gates
  // its resume action on that list rather than on `revokedAt`.
  if (strandedKeyIds.includes(initialKeyId)) {
    assertCurrent()
    await refreshAKForRotation(httpClient)
    throw new RotationStaleError()
  }
  if (strandedKeyIds.length > 0) {
    // Passed through with their original wrapping so one bad row cannot void the
    // rotation — and therefore cannot void a revocation. Logged loudly because a
    // row no device can open should not be silent: it is either planted or
    // corrupt.
    console.error(
      `[e2ee] keyring rows could not be re-wrapped and were passed through unchanged: ${strandedKeyIds.join(', ')}`,
    )
  }
  // The DEK rotation half, when this rotation is also one (revocation). Minted
  // under the NEW AK, so it needs no re-wrap and can never be stranded under a
  // stale AK, and it rides the rotate transaction so a failure adds no keyring
  // row at all — retrying a revocation cannot grow the keyring (THU-871).
  const mintedKeyId = opts.mintNewPrimary ? nextPrimaryKeyId(keys.map((key) => key.key_id)) : null
  const newPrimaryKey: WrappedKeyEntry | undefined = mintedKeyId
    ? { keyId: mintedKeyId, wrappedKey: (await mintDEK(newAK, mintedKeyId)).wrappedKey }
    : undefined

  // The pointer sealed into every envelope this rotation issues (THU-890): the
  // freshly minted id, or — on a non-mint rotation — this device's OWN stored
  // pointer, which itself only ever came from an adopted envelope. Never a
  // served metadata value, so a rollback cannot be laundered into a seal.
  const sealedPrimaryKeyId = mintedKeyId ?? (await getPrimaryKeyId())
  if (!sealedPrimaryKeyId) {
    throw new Error('No local primary key_id — cannot seal envelopes for this rotation')
  }
  // The epoch sealed next to it: one above the epoch of this device's AK; a
  // rotation requires that AK to be current. Only local state feeds it: a served
  // `key_version` could push it to 2^32-1, after which `wrapAK` refuses every rotation.
  const sealedKeyVersion = ((await getAKKeyVersion()) ?? 0) + 1

  // Who the new AK goes to. THE LIST IS SERVER-SUPPLIED, so every recipient is
  // checked against the OLD epoch's attestation before anything is wrapped —
  // otherwise a row the server wrote into `devices` with its own keys receives
  // the account key, and with it the whole keyring including the `"v1"` slot.
  // Excluded ids are skipped: a device being revoked is not re-attested, and
  // demanding a valid attestation from it would block its own revocation.
  const trustedDevices = await (opts.listTrustedDevices ?? (() => listTrustedDeviceKeys(httpClient)))()
  await assertDeviceAnchorsAreOurs(trustedDevices, oldCanaryKey, opts.excludeDeviceIds)

  // New canary under the NEW AK (THU-872) + new signing keypair. Independent of
  // the phrase, so this happens in BOTH modes — and it is what revocation's
  // bite rests on: the revoked device never receives the new AK, so its signing
  // identity dies with the old epoch.
  //
  // Minted BEFORE the envelopes and the recovery slot: both carry attestations
  // that must be signed with the NEW canary key, since that is the key the next
  // rotation will derive to verify them (THU-865).
  const { mintCanary, deriveSigningKeyPair } = await loadCanary()
  const { canaryIv, canaryCtext, canaryKey } = await mintCanary(newAK, getUserId())
  const { publicKeySpki } = await deriveSigningKeyPair(canaryKey)

  const envelopes = await buildDeviceEnvelopes(
    newAK,
    trustedDevices,
    sealedPrimaryKeyId,
    sealedKeyVersion,
    canaryKey,
    opts.excludeDeviceIds,
  )

  // DEK "0" as this rotation re-wrapped it, for any seal a new phrase or passkey needs.
  const dek0 = await unwrapDEK(dek0Wrapped, newAK, initialKeyId)
  const recoverySlot = await buildRecoverySlot(newAK, recovery, canaryKey, sealedPrimaryKeyId, sealedKeyVersion, dek0)
  const passkeySlot = await buildPasskeySlot(newAK, passkey, canaryKey, sealedPrimaryKeyId, sealedKeyVersion, dek0)

  // Built OUTSIDE the try below: a malformed escrow pin is a build
  // misconfiguration and must surface as-is, not masquerade as a stale-rotation 4xx.
  const orgEnvelope = await buildOrgEnvelope(newAK, getUserId())

  // Marked BEFORE the request — see the note in first-device setup. In 'new'
  // mode a lost response leaves the server anchored to a phrase this throw
  // discards, and the OLD phrase dead with it. The two branches below that
  // prove the rotation did not commit clear it again.
  if (recovery.mode === 'new') {
    assertCurrent()
    markRecoveryPhrasePending()
  }

  let committedKeyVersion: number
  try {
    assertCurrent()
    const { key_version: keyVersion } = await postRotate(httpClient, {
      proof,
      envelopes,
      wrappedKeys,
      newPrimaryKey,
      canaryIv,
      canaryCtext,
      signingPublicKey: publicKeySpki,
      kdfSalt: recovery.kdfSalt,
      ...recoverySlot,
      ...passkeySlot,
      orgEnvelope,
      stepUpOtp: opts.stepUpOtp,
    })
    committedKeyVersion = keyVersion
  } catch (err) {
    // A step-up refusal is NOT staleness: local state is fine and a refresh
    // would be noise — surface it so the caller prompts for the code.
    const refusal = await stepUpRefusalCode(err)
    if (refusal) {
      // Refused at the gate: nothing committed, so no phrase is owed.
      assertCurrent()
      clearRecoveryPhrasePending()
      throw new StepUpVerificationError(refusal, { cause: err })
    }
    if (err instanceof HttpError && rotationStaleStatuses.has(err.response.status)) {
      // Stale local state (concurrent rotation / device change) — re-fetch our
      // envelope + keyring so the caller can rebuild and retry. These are the
      // only two statuses the rotate route answers for staleness, and the set
      // is deliberately exact rather than "any 4xx": a 401, 426 or 429 is not
      // evidence that anyone rotated, and treating one as such runs a
      // server-driven key fetch inside the emergency cut — the dependency
      // THU-887 removed — and then tells the user to retry something that will
      // fail the same way.
      // 400/409 are the server REJECTING the rotation, so it did not commit and
      // the candidate phrase was never anchored.
      assertCurrent()
      clearRecoveryPhrasePending()
      assertCurrent()
      await refreshAKForRotation(httpClient)
      throw new RotationStaleError({ cause: err })
    }
    throw err
  }

  // PAST THE POINT OF NO RETURN. `postRotate` succeeded, so the server has
  // already replaced the AK, canary and signing key. In 'new' mode this is what
  // protects the caller's only copy of the freshly minted phrase: nothing here
  // may throw, or the account is left with a phrase nobody knows. ('keep' mode
  // has no unsaved secret to lose, but the same staging failure must not
  // surface as a rotation failure either.) A staging failure is caught below and
  // re-adopted rather than propagated.
  try {
    const nonExtractableAK = await reimportAsNonExtractable(newAK)
    assertCurrent()
    // The AK, its epoch and the pointer land in one transaction, and the codec
    // drops its cached primary, so neither a crash nor a failed staging below
    // leaves the new epoch encrypting under the old primary.
    await publishAK(nonExtractableAK, { keyVersion: sealedKeyVersion, primaryKeyId: sealedPrimaryKeyId })
    assertCurrent()
    await stageWrappedDEKs(newPrimaryKey ? [...wrappedKeys, newPrimaryKey] : wrappedKeys)
    assertCurrent()
    invalidateKeyringCache()
    if (newPrimaryKey) {
      // `invalidateKeyringCache` deliberately KEEPS the in-memory primary
      // pointer, so without this the codec would keep encrypting under the old
      // primary for the rest of the session even though the server moved on.
      assertCurrent()
      resetCodecState()
    }
    // Store the committed server version LAST, so it means "every local write
    // above landed". `ensureV2Encryption` reads it at boot to tell a current AK
    // from a stale one and re-adopt.
    assertCurrent()
    await storeKeyVersion(committedKeyVersion)
  } catch (err) {
    // The server committed the new epoch but this device did not adopt it. It
    // must NOT be left self-consistent on the OLD epoch: it would keep encoding
    // under a DEK a just-revoked device still holds, and — being internally
    // consistent — no unwrap would fail, so the codec's own self-heal never
    // fires. Re-adopt from the server via the canonical path (the same one the
    // codec calls on `unwrap-failed`). Best-effort: it must never propagate and
    // eat the freshly minted phrase the caller is about to return.
    //
    // This heals a TRANSIENT local write fault (quota, eviction, a torn write) —
    // the realistic trigger. A PERSISTENT fault is not fully closed here: the
    // stale AK is still in IndexedDB, so the codec re-reads it and keeps encoding
    // under the old primary. Closing that requires a boot-time local-vs-server
    // epoch check, which is tracked with the recovery-phrase-loss dual it shares
    // a fix with; it is out of scope for this best-effort retry.
    assertCurrent()
    console.error('[e2ee] AK rotation committed but local key staging failed — re-adopting from the server:', err)
    assertCurrent()
    await refreshAK(httpClient).catch((refreshErr) => {
      console.error(
        '[e2ee] re-adoption after a staging failure also failed — keys will re-stage on next use:',
        refreshErr,
      )
    })
  }
}

/**
 * Silent AK rotation: re-anchors the recovery slot (and the passkey slot, if any)
 * to the account's EXISTING public keys, so the user's 24-word phrase keeps
 * working and is never shown. Fails closed on either anchor. Device revocation
 * does NOT use this: it goes through `rotateForLockout`, which drops an
 * unverifiable passkey slot rather than refusing to lock a device out.
 *
 * Throws if the account has no stored recovery slot (see `readStoredRecoveryPlan`);
 * throws a retryable `RotationStaleError` when the server rejects a stale payload.
 */
const rotateAccountKey = (httpClient: HttpClient, opts: RotateAKOptions = {}): Promise<void> =>
  runAKRotation(httpClient, (canaryKey) => readStoredRecoveryPlan(httpClient, canaryKey), opts)

/**
 * Explicit recovery-phrase change: rotates the AK AND re-anchors the recovery
 * slot to a freshly minted phrase, so the old phrase stops working. Returns the
 * NEW 24-word phrase — the caller MUST display it, it exists nowhere else.
 */
const changeRecoveryPhrase = async (
  httpClient: HttpClient,
  opts: Pick<RotateAKOptions, 'listTrustedDevices' | 'stepUpOtp'> = {},
): Promise<string> => {
  const assertCurrent = captureEncryptionOperation()
  await assertAKVerified()
  const recovery = await mintRecoveryPlan()
  // Nothing to verify: this device minted the keys itself, so the served anchor
  // is never read. This is also the un-wedge for a v2 account whose row predates
  // the attestation column — one phrase change re-anchors it with a signed slot.
  assertCurrent()
  await runAKRotation(httpClient, async () => recovery, opts)
  dispatchRecoveryPhraseChanged()
  return recovery.recoveryPhrase
}

/**
 * Enroll the account's passkey as a sync-unlock slot: an AK rotation that anchors
 * a passkey slot to the keypair derived from its PRF output, keeping the
 * recovery phrase. Unlike a phrase change there is no step-up — the rotate proof
 * is the gate.
 */
const enrollPasskey = async (
  httpClient: HttpClient,
  { credentialId, prfOutput }: { credentialId: string; prfOutput: Uint8Array },
  opts: Pick<RotateAKOptions, 'listTrustedDevices'> = {},
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  await assertAKVerified()
  await assertPasskeySealSupported(httpClient)
  const { deriveSealedPasskeyKeyPair } = await loadPasskeyKey()
  const publicKeys = await deriveSealedPasskeyKeyPair(prfOutput)
  assertCurrent()
  await runAKRotation(
    httpClient,
    (canaryKey) => readStoredRecoveryPlan(httpClient, canaryKey),
    opts,
    async () => ({
      mode: 'new',
      credentialId,
      publicKeys,
    }),
  )
}

/**
 * Refuse to write a sealed slot to a backend that cannot store its seal: the
 * metadata of one that predates the column carries no `passkey_continuity` key,
 * and a sealed slot without its seal could never unlock.
 */
const assertPasskeySealSupported = async (httpClient: HttpClient): Promise<EncryptionMetadataResponse> => {
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (!('passkey_continuity' in metadata)) {
    throw new PasskeyContinuityUnsupportedError()
  }
  return metadata
}

/**
 * Seal an existing passkey slot in place: the user checks the passkey (a real
 * PRF ceremony), and one AK rotation rewrites the slot in the sealed format with
 * a seal from local DEK `"0"`, keeping the recovery slot exactly as stored. Runs
 * only on a verified device. A slot already in the sealed format is left alone.
 */
const migratePasskeyContinuity = async (
  httpClient: HttpClient,
  { credentialId, prfOutput }: { credentialId: string; prfOutput: Uint8Array },
  opts: Pick<RotateAKOptions, 'listTrustedDevices'> = {},
): Promise<'sealed' | 'alreadySealed'> => {
  const assertCurrent = captureEncryptionOperation()
  await assertAKVerified()
  const metadata = await assertPasskeySealSupported(httpClient)
  const { derivePasskeyKeyPair, deriveSealedPasskeyKeyPair } = await loadPasskeyKey()
  const servesKeysOf = async (keyPair: StoredKeyPair) =>
    metadata.passkey_credential_id === credentialId &&
    (await exportPublicKey(keyPair.ecdhPublicKey)) === metadata.passkey_ecdh_public_key &&
    exportMlKemPublicKey(keyPair.mlkemPublicKey) === metadata.passkey_mlkem_public_key
  const publicKeys = await deriveSealedPasskeyKeyPair(prfOutput)
  if (await servesKeysOf(publicKeys)) {
    return 'alreadySealed'
  }
  if (!(await servesKeysOf(await derivePasskeyKeyPair(prfOutput)))) {
    throw new PasskeyMismatchError()
  }
  assertCurrent()
  await runAKRotation(
    httpClient,
    (canaryKey) => readStoredRecoveryPlan(httpClient, canaryKey),
    opts,
    async () => ({
      mode: 'new',
      credentialId,
      publicKeys,
    }),
  )
  return 'sealed'
}

/**
 * Remove the passkey slot: an AK rotation that drops it, so the passkey can no
 * longer unlock the new AK. The served slot is never read, which is also the way
 * out of a `PasskeyAnchorError`. Run BEFORE deleting the passkey itself — the
 * server refuses to delete a passkey that still holds the slot.
 */
const removePasskeySlot = (
  httpClient: HttpClient,
  opts: Pick<RotateAKOptions, 'listTrustedDevices'> = {},
): Promise<void> =>
  // A fresh primary DEK too: someone who unwrapped the slot without enrolling a
  // device holds the current primary and must not read later writes. A device
  // that already unlocked through the slot is a trusted device, and keeps access
  // until it is revoked separately.
  runAKRotation(
    httpClient,
    (canaryKey) => readStoredRecoveryPlan(httpClient, canaryKey),
    { ...opts, mintNewPrimary: true },
    async () => ({ mode: 'none' }),
  )

/**
 * The rotation that locks a revoked device out (new AK + new primary DEK).
 *
 * The optional passkey slot must never block it: revocation is the emergency
 * action, and an unverifiable slot is exactly what an attacker would want to
 * leave behind. So a slot whose anchor fails verification is dropped instead of
 * re-wrapped — which only removes access — while the mandatory recovery slot still
 * fails closed as everywhere else. The drop is logged, not surfaced: the user only
 * notices that their passkey no longer unlocks sync, and can enroll it again.
 */
const rotateForLockout = (httpClient: HttpClient, opts: RotateAKOptions): Promise<void> =>
  runAKRotation(
    httpClient,
    (canaryKey) => readStoredRecoveryPlan(httpClient, canaryKey),
    { ...opts, mintNewPrimary: true },
    async (canaryKey) => {
      try {
        return await readStoredPasskeyPlan(httpClient, canaryKey)
      } catch (err) {
        if (!(err instanceof PasskeyAnchorError)) {
          throw err
        }
        console.error('[e2ee] dropping an unverifiable passkey slot during device lockout:', err)
        return { mode: 'none' }
      }
    },
  )

/**
 * Device revocation: cut server access, then rotate the AK AND mint a new
 * primary DEK in ONE atomic request. The AK rotation locks the removed device
 * out of the keyring (its envelope is gone and never re-issued); the new DEK
 * gives forward secrecy over future writes, under a key_id it never held.
 * Silent for the user: the recovery slot is re-anchored to the phrase they
 * already hold, so nothing needs to be shown.
 *
 * TWO STEPS, NOT THREE (THU-871). The DEK mint used to be its own request
 * between these two, and because it was neither atomic with the rotation nor
 * idempotent, the retry the rotation is *documented* to ask for
 * (`RotationStaleError`) minted another keyring row every time — so a user on a
 * flaky connection ratcheted their keyring toward the size at which no rotation
 * fits at all. Folded into `postRotate`, a failed attempt now adds nothing, and
 * the minted DEK is wrapped under the same AK the request installs, so it can
 * never be stranded under a stale one.
 *
 * ORDER IS LOAD-BEARING, AND THE CUT GOES FIRST ON PURPOSE (THU-887). Cutting
 * server access is the EMERGENCY half — someone is revoking a lost or stolen
 * device — while replacing the AK is the half that can fail. Making them one
 * atomic operation was tried and rejected: it puts the emergency behind the
 * failure-prone step, and two consequences were proved against it. A device
 * with a live session can deny its own revocation by looping a rotation
 * (every rotation replaces the signing key, invalidating the admin's in-flight
 * proof), and two devices whose public keys will not import wedge revocation
 * permanently, because revoking either still requires wrapping an envelope for
 * the other. Committing the cut independently is what keeps repair MONOTONE.
 *
 * So the residual is deliberate: between the cut and the rotation the removed
 * device still holds a live AK. It cannot reach the server, but it can read
 * what it already had plus anything written in that window. What closes the
 * loop is not atomicity but visibility — `listDevicesAwaitingLockout` makes an
 * outstanding rotation an observable account fact, so the UI can report it and
 * ANY device can finish it (see `finishDeviceLockout`).
 *
 * Remaining devices self-heal: their next decode of post-rotation data hits a
 * DEK that won't unwrap under their old AK, which triggers the responder's
 * `refreshAK` + re-staging path.
 */
const revokeDeviceAndRotate = async (
  httpClient: HttpClient,
  deviceId: string,
  opts: Pick<RotateAKOptions, 'listTrustedDevices'> = {},
): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  // Recovered ONCE for the whole revocation: the pre-flight below and the
  // revoke proof both need it. `refresh: false` is deliberate (THU-872): the
  // canary now opens only under the CURRENT AK, so a stale device cannot build
  // this proof from local material — but silently adopting a server-supplied
  // AK inside the emergency cut is exactly the dependency THU-887 removed.
  // Surface `StaleKeyMaterialError` instead; the UI offers an explicit
  // "refresh keys, then retry" step.
  assertCurrent()
  const canaryKey = await getCanaryKey(httpClient, { refresh: false })

  // PRE-FLIGHT, DELIBERATELY DISCARDED. This is the check that fails closed on
  // a served recovery anchor that does not verify (THU-865) and on an account
  // with no recovery slot at all — between them the likeliest way the rotation
  // below dies. Running it BEFORE the cut turns both into an abort with nothing
  // applied, instead of a device that looks revoked and is not locked out.
  //
  // The result is NOT handed to the rotation, which must re-read the anchor
  // itself: a phrase change on another device between here and there would
  // otherwise be silently reverted by this stale-but-verified copy. One extra
  // metadata fetch is the price of that, and it buys the narrower window.
  await readStoredRecoveryPlan(httpClient, canaryKey)
  // The escrow pin is deliberately NOT checked here. A P-256-only or malformed
  // pin is a build misconfiguration that no retry can fix, so failing before the
  // cut would leave the user unable to cut off a lost device at all. Past the
  // cut it fails the rotation into `LockoutIncompleteError` instead, with the
  // device already offline and the lockout finishable once the build is fixed.

  assertCurrent()
  await revokeDeviceWithProof(httpClient, deviceId, canaryKey)

  // Past the cut. Everything from here is the rotation, and a failure means the
  // device is revoked but not locked out — tagged rather than propagated raw so
  // the UI can say which of the two happened instead of hedging both.
  try {
    assertCurrent()
    await rotateForLockout(httpClient, { ...opts, excludeDeviceIds: [deviceId] })
  } catch (err) {
    throw new LockoutIncompleteError({ cause: err })
  }
}

/**
 * Finish a revocation whose AK rotation never landed (THU-887): rotate the AK
 * and mint the fresh primary DEK that gives forward secrecy over the key the
 * removed device held.
 *
 * Takes no device id, and needs none — the target is already revoked, so it is
 * already absent from the server's own `listEnvelopeCapableDevices` predicate
 * and needs no exclusion. Callers find the accounts that need this from
 * `fetchLockoutPending`, not from local state, which is what lets a revocation
 * that failed on one device be completed from another.
 *
 * Never called automatically. An auto-retry driven by a server-supplied "this
 * is owed" signal would hand a malicious server an induced-rotation loop, and
 * every rotation mints a keyring row — inventing a denial-of-service to fix a
 * visibility bug.
 */
const finishDeviceLockout = async (httpClient: HttpClient): Promise<void> => {
  const assertCurrent = captureEncryptionOperation()
  // Tagged for the same reason as the rotation half of `revokeDeviceAndRotate`,
  // and it matters MORE here: this path exists only because a cut already
  // committed, so an untagged failure reaches `describeRevokeFailure` as an
  // unknown error and is reported as "Nothing was changed. The device was not
  // revoked." — false on every run of this function.
  try {
    assertCurrent()
    await rotateForLockout(httpClient, {})
  } catch (err) {
    throw new LockoutIncompleteError({ cause: err })
  }
}

// =============================================================================
// WS4 — Migrator (v1 → v2)
// =============================================================================

export type MigrateResult =
  | { outcome: 'migrated'; recoveryKey: string }
  | { outcome: 'followed' }
  | { outcome: 'awaiting-approval' }
  | { outcome: 'not-applicable' }
  | { outcome: 'not-eligible' }

export type MigrateToV2Options = {
  /** Forwarded to the follower path taken on a 409 CAS-loss (tests). */
  getLegacyV1Sample?: () => Promise<LegacyV1Sample | null>
}

/** The legacy CK the migrator will absorb, plus the D1 possession proof it produced. */
type AbsorbedLegacyCK = { legacyCK: CryptoKey; possessionProof: string }

/**
 * Whether `candidate` is the same AES-GCM key as the CK this device kept from v1.
 *
 * A probe rather than a byte comparison because v1 stored the CK
 * NON-EXTRACTABLE (`storeCK(nonExtractableCK)` on the v1 branch), so neither key
 * can be exported — and for the same reason the local copy can never be wrapped
 * into the keyring itself. Sealing under one key and opening under the other
 * proves equality without extracting either: a GCM auth tag cannot be satisfied
 * by a different key.
 */
const ckMatchesLocal = async (localCK: CryptoKey, candidate: CryptoKey): Promise<boolean> => {
  const probe = crypto.randomUUID()
  const sealed = await encrypt(probe, localCK)
  try {
    return (await decrypt(sealed, candidate)) === probe
  } catch {
    return false
  }
}

/**
 * Refuse a server-offered legacy CK that provably is not this account's (THU-877).
 *
 * FAILS CLOSED, unlike `runContinuityCheck`, which runs the same shape on the
 * FOLLOWER path behind the server-side D1 proof and must never block an unlock.
 * Here the envelope is the only thing between a forged CK and every pre-migration
 * row, and absorbing the wrong one seals that data under a key nobody holds. It
 * throws rather than returning `not-eligible` because a provably-wrong CK is
 * tampering, not an ineligible device, and must not be retried silently at boot.
 *
 * ANY POSITIVE SETTLES IT; ONLY A CONFIRMED NEGATIVE REFUSES. A GCM auth tag
 * cannot be forged, so a candidate that opens real account material IS the CK
 * and the check is over. A failure proves much less: the sampler can only ever
 * return a row that already FAILED to decode (a successful decode is stored as
 * plaintext), so its pool is exactly the rows least likely to prove anything —
 * a previous account's leftover, an upload sealed under a stale cached CK, a
 * torn write. Treating one such row as proof of tampering wedged accounts on v1
 * permanently, since nothing commits and every later launch repeats the abort.
 *
 * So the sample is consulted first and believed only when it SUCCEEDS. When it
 * fails, the retained local CK decides: a match proves the offer genuine and the
 * row merely unreadable; a mismatch is the one negative strong enough to refuse
 * on, because that copy is the only legacy key material a server cannot
 * influence. Order still matters — asking the local copy first would reject a
 * legitimate migration on a browser carrying a previous account's leftover CK
 * (a wipe that threw and was logged-and-continued, `src/lib/cleanup.ts`), which
 * a synced row settles cleanly.
 *
 * Residual: with neither a readable legacy row nor a local CK there is nothing to
 * verify against and a forged envelope is still absorbed. Siblings then refuse the
 * poisoned keyring in `followToV2`, so it cannot spread past this device.
 */
const assertCandidateCKIsOurs = async (
  candidate: CryptoKey,
  getSample: () => Promise<LegacyV1Sample | null>,
): Promise<void> => {
  const sample = await getSample()
  if (sample && (await ckOpensLegacySample(candidate, sample))) {
    return
  }

  const localCK = await getLegacyCK()
  if (localCK) {
    if (await ckMatchesLocal(localCK, candidate)) {
      return
    }
    throw new Error(
      'E2EE migration aborted — the legacy key the server offered does not match the one this device kept from ' +
        'v1 (THU-877)',
    )
  }

  if (sample) {
    throw new Error(
      "E2EE migration aborted — the legacy key the server offered cannot decrypt this account's own legacy " +
        'data, and this device kept no v1 key to check it against (THU-877)',
    )
  }
}

/** Unwrap the legacy CK from this device's v1 envelope and prove it is ours before absorbing it. */
const resolveLegacyCK = async (
  httpClient: HttpClient,
  canary: { iv: string; ctext: string },
  keyPair: StoredKeyPair,
  getSample: () => Promise<LegacyV1Sample | null>,
): Promise<AbsorbedLegacyCK | 'awaiting-approval' | null> => {
  // A device enrolled against a v1 account has no envelope until a trusted
  // sibling approves it. Scoped to the envelope fetch and mirroring `followToV2`:
  // without it an ordinary pending device reports a raw `404` on the setup screen
  // instead of the approval-waiting state, with no way forward from there.
  const envelope = await fetchMyEnvelope(httpClient).catch((err: unknown) => {
    if (err instanceof HttpError && err.response.status === 404) {
      return null
    }
    throw err
  })
  if (!envelope) {
    return 'awaiting-approval'
  }
  const legacyCK = await unwrapLegacyCK(envelope.wrappedCK, keyPair.ecdhPrivateKey, keyPair.mlkemSecretKey).catch(
    () => null,
  )
  if (!legacyCK) {
    return null
  }
  // D1 possession proof: only a CK matching the served canary recovers its secret.
  // A2 authors both the envelope and the canary, so this alone proves nothing —
  // hence the check below, against material A2 does not author.
  const { recoverCanarySecretV1 } = await loadCanary()
  const possessionProof = await recoverCanarySecretV1(legacyCK, canary.iv, canary.ctext)
  if (!possessionProof) {
    return null
  }
  await assertCandidateCKIsOurs(legacyCK, getSample)
  return { legacyCK, possessionProof }
}

/** Outcome of posting a v1→v2 upgrade: committed, or beaten to the CAS by another device. */
type UpgradeCommit = { outcome: 'migrated'; recoveryKey: string } | { outcome: 'lost-race' }

/**
 * The commit half of the v1→v2 migration, shared by the migrator and by recovery
 * with a v1 phrase: absorb a proven legacy CK as the `"v1"` slot, mint the new
 * AK, primary DEK `"0"`, canary, recovery slot and this device's envelope, POST
 * `/upgrade`, and persist locally only once it committed.
 *
 * `anchor` picks how DEK `"0"` is witnessed: `reconcile` is the migrator's
 * behaviour; `mint` overwrites the stored anchor, for a device that held no AK,
 * where any anchor left behind belongs to a previous account.
 */
const commitV2Upgrade = async (
  httpClient: HttpClient,
  keyPair: StoredKeyPair,
  {
    legacyCK,
    possessionProof,
    stepUpOtp,
    anchor,
  }: AbsorbedLegacyCK & { stepUpOtp?: string; anchor: 'reconcile' | 'mint' },
): Promise<UpgradeCommit> => {
  const assertCurrent = captureEncryptionOperation()

  // Mint the new AK + fresh primary DEK '0'; absorb the CK as the '"v1"' slot.
  const recovery = await mintRecoveryPlan()
  const newAK = await generateAK(true)

  const { wrappedKey: wrappedDek0, dek: dek0 } = await mintDEK(newAK, initialKeyId)
  const wrappedV1 = await wrapDEK(legacyCK, newAK, legacyKeyId)

  // Anchored to the new AK (THU-872); the v1 possession proof below still uses
  // the LEGACY canary the server currently stores — two different artifacts.
  const { mintCanary, deriveSigningKeyPair } = await loadCanary()
  const { canaryIv, canaryCtext, canaryKey } = await mintCanary(newAK, getUserId())
  const { publicKeySpki } = await deriveSigningKeyPair(canaryKey)

  const self: TrustedDevicePublicKeys = {
    id: getDeviceId(),
    publicKey: await exportPublicKey(keyPair.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(keyPair.mlkemPublicKey),
    // Self: nothing to verify, and nothing has attested it yet.
    attestation: null,
  }
  // Siblings must re-enter fingerprint-verified approval; no server-selected key receives this AK.
  // The first v2 epoch. Never derived from the served v1 `key_version`, which
  // the server controls.
  const sealedKeyVersion = 1
  const envelopes = await buildDeviceEnvelopes(newAK, [self], initialKeyId, sealedKeyVersion, canaryKey)
  const recoverySlot = await buildRecoverySlot(newAK, recovery, canaryKey, initialKeyId, sealedKeyVersion, dek0)

  const { nonce } = await fetchChallenge(httpClient, 'upgrade')

  // Built OUTSIDE the try below: a malformed escrow pin is a build
  // misconfiguration and must surface as-is, not be re-classified as a refusal.
  const orgEnvelope = await buildOrgEnvelope(newAK, getUserId())

  // Marked BEFORE the request — see the matching note in first-device setup. A
  // lost response here is worse: the flip anchors recovery to this phrase AND
  // kills the v1 one, so an unmarked loss leaves the account with no openable
  // recovery slot at all. A refusal below clears it again, since that genuinely
  // did not commit.
  assertCurrent()
  markRecoveryPhrasePending()

  let keyVersion: number
  try {
    assertCurrent()
    const upgraded = await postUpgrade(httpClient, {
      nonce,
      possessionProof,
      stepUpOtp,
      envelopes,
      wrappedKeys: [
        { keyId: initialKeyId, wrappedKey: wrappedDek0 },
        { keyId: legacyKeyId, wrappedKey: wrappedV1 },
      ],
      primaryKeyId: initialKeyId,
      canaryIv,
      canaryCtext,
      signingPublicKey: publicKeySpki,
      kdfSalt: recovery.kdfSalt,
      ...recoverySlot,
      orgEnvelope,
    })
    keyVersion = upgraded.key_version
  } catch (err) {
    // Any answer below 500 is the server refusing the upgrade: the flip did not
    // happen and this candidate phrase was never anchored. A network error,
    // timeout or 5xx may still have committed, so the marker stays for those.
    if (err instanceof HttpError && err.response.status < 500) {
      assertCurrent()
      clearRecoveryPhrasePending()
    }
    const refusal = await stepUpRefusalCode(err)
    if (refusal) {
      throw new StepUpVerificationError(refusal, { cause: err })
    }
    // CAS-loss: another device migrated first. Each caller decides what that
    // means for this device.
    if (err instanceof HttpError && err.response.status === 409) {
      return { outcome: 'lost-race' }
    }
    throw err
  }

  // PAST THE POINT OF NO RETURN. postUpgrade committed the v2 flip and anchored
  // recovery to `recovery.recoveryPhrase`, so the old v1 phrase is dead and this
  // one is the account's ONLY recovery. It must reach the caller even if local
  // persistence fails — mirror of `runAKRotation`. A staging failure is caught,
  // not propagated: device access self-heals on the next boot (`ensureV2Encryption`
  // sees scheme 2 + no local AK and follows), while the phrase is returned now.
  //
  // Write the keyring and the committed server version BEFORE the AK, which lands
  // with its sealed epoch and primary, so a
  // persisted AK always implies a complete keyring (a crash mid-write leaves no
  // AK → the device re-runs migration/follow rather than an AK-without-primary state).
  try {
    assertCurrent()
    await stageWrappedDEKs([
      { keyId: initialKeyId, wrappedKey: wrappedDek0 },
      { keyId: legacyKeyId, wrappedKey: wrappedV1 },
    ])
    assertCurrent()
    await storeKeyVersion(keyVersion)
    const nonExtractableAK = await reimportAsNonExtractable(newAK)
    assertCurrent()
    await publishAK(nonExtractableAK, { keyVersion: sealedKeyVersion, primaryKeyId: initialKeyId })
    // Same reasoning as first-device setup: witness DEK "0" from the AK this
    // device just minted, not from whatever a later keyring fetch returns.
    if (anchor === 'mint') {
      const mintedAnchor = await mintKeyringAnchor(dek0)
      assertCurrent()
      await storeKeyringAnchor(mintedAnchor)
    } else {
      assertCurrent()
      await reconcileKeyringAnchor()
    }
    assertCurrent()
    invalidateKeyringCache()
  } catch (err) {
    assertCurrent()
    console.error(
      '[e2ee] v2 migration committed on the server but local key staging failed — this device will re-follow on next boot; returning the phrase so it is not lost:',
      err,
    )
  }

  return { outcome: 'migrated', recoveryKey: recovery.recoveryPhrase }
}

/**
 * Migrate this v1 account to v2. Eligibility: `scheme_version == 1`, this
 * device holds the legacy CK (its v1 envelope unwraps and decrypts the canary),
 * and it is trusted. The migrator:
 *  1. absorbs the CK into the keyring as the reserved `"v1"` slot,
 *  2. mints a fresh primary DEK `"0"` + a fresh random AK + a new recovery phrase,
 *  3. wraps the keyring (both `"0"` and `"v1"`) under the new AK,
 *  4. writes the only device envelope for the migrator's local keys; the recovery
 *     slot and any pinned organizational escrow key also receive wrapped copies
 *     of the new account key,
 *  5. registers the signing key + kdf_salt + recovery slot + new canary,
 *  6. recovers the D1 possession proof (v1 CK decrypt of the canary, NO AAD),
 *  7. POSTs `/upgrade`, which CAS-flips `scheme_version 1→2` as its last step.
 *
 * The candidate AK/DEK/phrase are persisted ONLY on HTTP 200. On a 409 CAS-loss
 * (another device migrated first) nothing local is written. The follower path
 * waits for verified approval unless this device already has a valid recipient envelope.
 */
const migrateToV2 = async (httpClient: HttpClient, opts: MigrateToV2Options = {}): Promise<MigrateResult> => {
  const assertCurrent = captureEncryptionOperation()
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (metadata.scheme_version !== 1) {
    return { outcome: 'not-eligible' }
  }
  if (!metadata.canary_iv || !metadata.canary_ctext) {
    return { outcome: 'not-eligible' }
  }

  const keyPair = await getKeyPair()
  if (!keyPair) {
    return { outcome: 'not-eligible' }
  }

  // Absorb the legacy CK — preferring this device's own copy over the one the
  // server offers, and never absorbing a server-offered CK that cannot open this
  // account's real legacy data (THU-877).
  const absorbed = await resolveLegacyCK(
    httpClient,
    { iv: metadata.canary_iv, ctext: metadata.canary_ctext },
    keyPair,
    opts.getLegacyV1Sample ?? defaultGetLegacyV1Sample,
  )
  if (absorbed === 'awaiting-approval') {
    return { outcome: 'awaiting-approval' }
  }
  if (!absorbed) {
    return { outcome: 'not-eligible' }
  }
  const committed = await commitV2Upgrade(httpClient, keyPair, { ...absorbed, anchor: 'reconcile' })
  if (committed.outcome === 'lost-race') {
    // Another device won the CAS: re-classify as a follower and surface its
    // ACTUAL outcome (may be awaiting-approval / not-applicable if this device's
    // envelope isn't visible yet).
    assertCurrent()
    return followToV2(httpClient, { getLegacyV1Sample: opts.getLegacyV1Sample })
  }
  return committed
}

// =============================================================================
// WS5 — Follower (scheme_version == 2, no local AK)
// =============================================================================

/** One legacy v1 ciphertext sampled from local storage for the continuity check. */
export type LegacyV1Sample = { iv: string; ciphertext: string }

export type FollowToV2Options = {
  /**
   * Dependency seam (tests + skip control). Returns one legacy v1 ciphertext to
   * prove the incoming `"v1"` slot is the genuine CK, or null to skip the check.
   */
  getLegacyV1Sample?: () => Promise<LegacyV1Sample | null>
}

export type FollowResult = { outcome: 'followed' } | { outcome: 'awaiting-approval' } | { outcome: 'not-applicable' }

/** Parse a legacy v1 wire value `__enc:<iv>:<ct>` into its two base64 segments. */
const parseLegacyV1Value = (value: string): LegacyV1Sample | null => {
  if (!value.startsWith(encPrefix) || value.startsWith(encV2Prefix)) {
    return null
  }
  const [iv, ciphertext, ...extra] = value.slice(encPrefix.length).split(':')
  if (!iv || !ciphertext || extra.length > 0) {
    return null
  }
  return { iv, ciphertext }
}

/**
 * Default continuity-check sampler: scan the encrypted columns for one legacy
 * (`__enc:` but not `__enc:v2:`) value left behind by a fail-open decode. These
 * are the only local v1 ciphertexts (successful decodes store plaintext), so an
 * empty result means there is nothing to verify → the caller skips the check.
 * Any error is swallowed to a skip — the check is defense-in-depth atop the
 * server-side D1 proof and must never block unlock.
 */
const defaultGetLegacyV1Sample = async (): Promise<LegacyV1Sample | null> => {
  try {
    const db = getDb()
    for (const [table, columns] of Object.entries(encryptedColumnsMap)) {
      for (const column of columns) {
        const rows = await db.all<{ v: string | null }>(
          sql.raw(
            `SELECT "${column}" AS v FROM "${table}" ` +
              `WHERE "${column}" LIKE '${encPrefix}%' AND "${column}" NOT LIKE '${encV2Prefix}%' LIMIT 1`,
          ),
        )
        const value = rows[0]?.v
        const parsed = typeof value === 'string' ? parseLegacyV1Value(value) : null
        if (parsed) {
          return parsed
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * D1 follower continuity check (defense-in-depth): decrypt one synced-down
 * legacy v1 value with the candidate `"v1"` slot and NO AAD. A GCM auth-tag
 * success proves the slot is the genuine CK; a failure means the keyring was
 * tampered with (hostile migrator) → reject. Skips when no legacy sample is
 * available (nothing to verify).
 *
 * Takes the candidate keyring as an ARGUMENT rather than reading the staged
 * copy: it must be possible to run this before anything is written to
 * IndexedDB. A rejected keyring that had already been persisted would leave the
 * AK behind, and `ensureV2Encryption` short-circuits to `already-v2` on AK
 * presence — so the check would never run again on that device.
 *
 * DELIBERATELY DIVERGENT from `assertCandidateAKIsOurs`, which has the same
 * shape (verify a server-supplied keyring against locally-held ciphertext) and
 * the opposite failure policy. This one SKIPS when no sample exists and
 * swallows errors into a skip, because it is defence-in-depth behind the
 * server-side D1 proof and must never block an unlock. That one FAILS CLOSED,
 * because it is the only thing standing between a malicious server and every
 * future write. Do not harmonize them.
 */
const ckOpensLegacySample = async (ck: CryptoKey, sample: LegacyV1Sample): Promise<boolean> => {
  try {
    await decrypt({ iv: sample.iv, ciphertext: sample.ciphertext }, ck)
    return true
  } catch {
    return false
  }
}

const runContinuityCheck = async (
  ak: CryptoKey,
  keyring: WrappedKeyEntry[],
  getSample: () => Promise<LegacyV1Sample | null>,
): Promise<void> => {
  const sample = await getSample()
  if (!sample) {
    return
  }
  const wrappedV1 = keyring.find((entry) => entry.keyId === legacyKeyId)?.wrappedKey
  if (!wrappedV1) {
    // No `"v1"` slot (account never had legacy data) — nothing to check.
    return
  }
  const v1Dek = await unwrapDEK(wrappedV1, ak, legacyKeyId)
  if (await ckOpensLegacySample(v1Dek, sample)) {
    return
  }
  // The sample did not open — which is not yet evidence of tampering, since the
  // only values the sampler can return are ones that already failed to decode.
  // Consult the one anchor a server cannot influence before rejecting: a
  // retained v1 CK that matches the served slot proves the slot genuine and the
  // row merely unreadable. Used as a POSITIVE only; a device without one, or
  // carrying a previous account's leftover, is left exactly where it was, so
  // this cannot newly block an unlock.
  const localCK = await getLegacyCK()
  if (localCK && (await ckMatchesLocal(localCK, v1Dek))) {
    return
  }
  throw new Error('E2EE continuity check failed — the staged keyring could not decrypt legacy data')
}

/**
 * Follow a migration performed by another device (WS5): `scheme_version == 2`
 * and this device has no local AK. Fetches this device's AK envelope (written by
 * the migrator), unwraps the AK, VERIFIES continuity, and only then persists the
 * AK + keyring (the `"v1"` slot rides along — followers NEVER absorb). Returns
 * `awaiting-approval` when the envelope does not exist yet.
 *
 * Verify-then-persist is the whole point of the ordering: the continuity check
 * exists to reject a keyring planted by a hostile migrator, and persisting first
 * defeated it. A rejected keyring left the AK in IndexedDB, and
 * `ensureV2Encryption` returns `already-v2` whenever an AK is present — so the
 * next boot skipped straight past the check that had just failed, permanently.
 * Nothing is written until the keyring proves it can read this account's legacy
 * data, so a rejection leaves the device untouched and the check re-runs.
 */
const followToV2 = async (httpClient: HttpClient, opts: FollowToV2Options = {}): Promise<FollowResult> => {
  const assertCurrent = captureEncryptionOperation()
  const metadata = await fetchEncryptionMetadata(httpClient)
  if (metadata.scheme_version !== 2) {
    return { outcome: 'not-applicable' }
  }

  const keyPair = await getKeyPair()
  if (!keyPair) {
    throw new Error('Key pair not found in IndexedDB')
  }

  const envelope = await fetchMyEnvelope(httpClient).catch((err: unknown) => {
    if (err instanceof HttpError && err.response.status === 404) {
      return null
    }
    throw err
  })
  if (!envelope) {
    return { outcome: 'awaiting-approval' }
  }

  const opened = await unwrapAK(envelope.wrappedCK, keyPair.ecdhPrivateKey, keyPair.mlkemSecretKey)
  const { ak, primaryKeyId: sealedPrimaryKeyId } = opened

  const fetched = await fetchKeyring(httpClient)
  await assertFirstEnvelopeRecipient(httpClient, ak, envelope.attestation)
  const keyring: WrappedKeyEntry[] = fetched.keys.map((key) => ({ keyId: key.key_id, wrappedKey: key.wrapped_key }))
  await runContinuityCheck(ak, keyring, opts.getLegacyV1Sample ?? defaultGetLegacyV1Sample)

  assertCurrent()
  await publishAK(ak, opened)
  // Persist the keyring the continuity check just VERIFIED. This used to call
  // `stageKeyring`, which re-fetched — so the checked keyring and the stored one
  // were different reads, and that call could itself adopt a fresh envelope AK,
  // un-setting the AK verified two lines above (THU-869). Going straight to
  // `applyKeyring` also means a follow can no longer reach an adoption path at
  // all, which is the property rather than a side effect.
  //
  // No DEK "0" witness check here: a follow only runs with no local AK
  // (`ensureV2Encryption` short-circuits on one), so there is never an anchor to
  // check against. The v1 continuity check above is this path's anchor.
  assertCurrent()
  await applyKeyring(fetched, sealedPrimaryKeyId)

  return { outcome: 'followed' }
}

// =============================================================================
// WS6 — Idempotent migrator/follower entry point (wired at app init by Track F)
// =============================================================================

export type EnsureV2Result =
  | { outcome: 'migrated'; recoveryKey: string }
  | { outcome: 'followed' }
  | { outcome: 'already-v2' }
  | { outcome: 'awaiting-approval' }
  | { outcome: 'not-applicable' }

/**
 * Run the migrator/follower check once, idempotently (WS6). Decides from the
 * server metadata + local AK presence:
 *  - already has a local AK → `already-v2` (nothing to do)
 *  - `scheme_version == 1` → attempt migration (may fall through to follow)
 *  - `scheme_version == 2`, no local AK → follow
 *  - no metadata / not eligible → `not-applicable`
 */
const ensureV2Encryption = async (httpClient: HttpClient, opts: FollowToV2Options = {}): Promise<EnsureV2Result> => {
  const assertCurrent = captureEncryptionOperation()
  const metadata = await fetchEncryptionMetadata(httpClient).catch((err: unknown) => {
    if (err instanceof HttpError && err.response.status === 404) {
      return null
    }
    throw err
  })
  if (!metadata) {
    return { outcome: 'not-applicable' }
  }

  if (await getAK()) {
    // A local AK exists — but is it the CURRENT one? A post-commit staging
    // failure (see `runAKRotation`) can leave a device holding a stale AK while
    // the server moved on, and it stays that way: nothing here re-adopts, and a
    // consistent old-epoch device never trips the codec's unwrap-failure heal.
    // If the stored epoch is behind the server's, re-adopt before reporting
    // ready so the device cannot keep encoding under the old primary — the DEK a
    // just-revoked device still holds. Server-steering-safe: `refreshAK` adopts
    // from this device's own verified envelope and never trusts a served
    // pointer, so a server lying about `key_version` can at most force a
    // re-adoption of the genuine current envelope. A refresh failure surfaces
    // (init already tolerates throws from the migrate/follow paths below).
    const localKeyVersion = await getKeyVersion()
    if (localKeyVersion !== null && localKeyVersion < metadata.key_version) {
      assertCurrent()
      await refreshAK(httpClient)
    }
    return { outcome: 'already-v2' }
  }

  if (metadata.scheme_version === 1) {
    assertCurrent()
    const result = await migrateToV2(httpClient, { getLegacyV1Sample: opts.getLegacyV1Sample })
    // 'not-eligible' is a migrator-internal outcome; surface it as not-applicable.
    return result.outcome === 'not-eligible' ? { outcome: 'not-applicable' } : result
  }

  assertCurrent()
  return followToV2(httpClient, opts)
}

// =============================================================================
// Flow G — Full wipe (clear all keys)
// =============================================================================

export const handleFullWipe = async (lock?: KeyStoreLock): Promise<void> => {
  await clearAllKeys(lock)
  resetCodecState()
}

// All public key-changing flows share one writer. Internal calls stay inside the
// admitted operation, so a rotation can refresh or migrate without re-queuing itself.

/** Serialize local key publication and reject work queued by a previous account lifetime. */
const serializeKeyOperation =
  <Args extends unknown[], Result>(
    operation: (client: HttpClient, ...args: Args) => Promise<Result>,
  ): ((client: HttpClient, ...args: Args) => Promise<Result>) =>
  async (client, ...args) => {
    requireEncryptedSyncSupport()
    const assertCurrent = captureEncryptionOperation()
    const scopedClient = createEncryptionOperationClient(client, getEncryptionOperationSignal(), assertCurrent)
    return withKeyStoreLock(async (lock) => {
      assertCurrent()
      await getKeyPair(lock)
      assertCurrent()
      return operation(scopedClient, ...args)
    })
  }

const serializedRegisterThisDevice = serializeKeyOperation(registerThisDevice)
const serializedStageKeyring = serializeKeyOperation(stageKeyring)
const serializedRefreshAK = serializeKeyOperation(refreshAK)
const serializedCompleteFirstDeviceSetup = serializeKeyOperation(completeFirstDeviceSetup)
const serializedApproveDevice = serializeKeyOperation(approveDevice)
const serializedDenyDeviceWithProof = serializeKeyOperation(denyDeviceWithProof)
const serializedSetDeviceNodeIdWithProof = serializeKeyOperation(setDeviceNodeIdWithProof)
const lockedRevokeDeviceWithProof = serializeKeyOperation(revokeDeviceWithProof)
// Pre-encryption revocation uses no account keys and remains available on older runtimes.
const serializedRevokeDeviceWithProof = (...args: Parameters<typeof revokeDeviceWithProof>): Promise<void> =>
  supportsKeyStoreLock() ? lockedRevokeDeviceWithProof(...args) : revokeDeviceWithProof(...args)
const serializedCheckApprovalAndUnwrap = serializeKeyOperation(checkApprovalAndUnwrap)
const serializedRecoverWithKey = serializeKeyOperation(recoverWithKey)
const serializedRequestV1RecoveryCode = serializeKeyOperation(requestV1RecoveryCode)
const serializedUnlockWithPasskey = serializeKeyOperation(unlockWithPasskey)
const serializedRotateAccountKey = serializeKeyOperation(rotateAccountKey)
const serializedChangeRecoveryPhrase = serializeKeyOperation(changeRecoveryPhrase)
const serializedEnrollPasskey = serializeKeyOperation(enrollPasskey)
const serializedMigratePasskeyContinuity = serializeKeyOperation(migratePasskeyContinuity)
const serializedRemovePasskeySlot = serializeKeyOperation(removePasskeySlot)
const serializedRevokeDeviceAndRotate = serializeKeyOperation(revokeDeviceAndRotate)
const serializedFinishDeviceLockout = serializeKeyOperation(finishDeviceLockout)
const serializedMigrateToV2 = serializeKeyOperation(migrateToV2)
const serializedFollowToV2 = serializeKeyOperation(followToV2)
const serializedEnsureV2Encryption = serializeKeyOperation(ensureV2Encryption)

export {
  serializedRegisterThisDevice as registerThisDevice,
  serializedStageKeyring as stageKeyring,
  serializedRefreshAK as refreshAK,
  serializedCompleteFirstDeviceSetup as completeFirstDeviceSetup,
  serializedApproveDevice as approveDevice,
  serializedDenyDeviceWithProof as denyDeviceWithProof,
  serializedSetDeviceNodeIdWithProof as setDeviceNodeIdWithProof,
  serializedRevokeDeviceWithProof as revokeDeviceWithProof,
  serializedCheckApprovalAndUnwrap as checkApprovalAndUnwrap,
  serializedRecoverWithKey as recoverWithKey,
  serializedRequestV1RecoveryCode as requestV1RecoveryCode,
  serializedUnlockWithPasskey as unlockWithPasskey,
  serializedRotateAccountKey as rotateAccountKey,
  serializedChangeRecoveryPhrase as changeRecoveryPhrase,
  serializedEnrollPasskey as enrollPasskey,
  serializedMigratePasskeyContinuity as migratePasskeyContinuity,
  serializedRemovePasskeySlot as removePasskeySlot,
  serializedRevokeDeviceAndRotate as revokeDeviceAndRotate,
  serializedFinishDeviceLockout as finishDeviceLockout,
  serializedMigrateToV2 as migrateToV2,
  serializedFollowToV2 as followToV2,
  serializedEnsureV2Encryption as ensureV2Encryption,
}
