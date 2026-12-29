/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, beforeEach, afterEach, afterAll, mock, spyOn } from 'bun:test'
import { useConfigStore } from '@/api/config-store'
import { withKeyStoreLock } from '@/crypto/key-store-lock'
import { invalidateEncryptionOperations, EncryptionOperationCancelledError } from '@/crypto/key-storage-lifetime'
import { getAuthToken } from '@/lib/auth-token'
import { setCachedSession, clearCachedSession } from '@/lib/session-cache'
import { createAuthenticatedClient, type HttpClient } from '@/lib/http'
import {
  generateAK,
  generateKeyPair,
  generateMlKemKeyPair,
  generateDEK,
  mintDEK,
  wrapAK,
  wrapUnversionedAK,
  wrapDEK,
  unwrapDEK,
  unwrapAK,
  wrapLegacyCK,
  encrypt,
  decrypt,
  exportPublicKey,
  exportMlKemPublicKey,
  importPublicKey,
  importMlKemPublicKey,
  base64ToUint8Array,
  uint8ArrayToBase64,
  anchorVersion,
  keyringAnchorOpens,
  mintKeyringAnchor,
  type KeyringAnchor,
  type StoredKeyPair,
  OrgEscrowKeyError,
} from '@/crypto'
import {
  deriveSigningKeyPair,
  mintCanary,
  signDeviceAttestation,
  signPasskeyAttestation,
  signRecoveryAttestation,
  unwrapCanaryKey,
} from '@/crypto/canary'
import {
  decodeRecoveryKey,
  deriveRecoveryKeyPairFromSeed,
  encodeRecoverySeed,
  generateKdfSalt,
  generateRecoverySeed,
  kdfSaltRequiresContinuity,
  recoveryContinuityHolds,
  sealRecoveryContinuity,
} from '@/crypto/recovery-key'
import {
  derivePasskeyKeyPair,
  deriveSealedPasskeyKeyPair,
  passkeyContinuityHolds,
  sealPasskeyContinuity,
} from '@/crypto/passkey-key'
import { createDeviceApprovalFingerprint } from '@/crypto/device-approval-fingerprint'
import {
  createApprovalCodeContext,
  createApprovalCommitment,
  createApprovalNonce,
  createApprovalSessionId,
  deriveApprovalCode,
} from '@/crypto/device-approval-code'
import { clearRecoveryPhrasePending, isRecoveryPhrasePending } from '@/lib/recovery-phrase-pending'
import { generateOrgEscrowKeys, openOrgEnvelope, type OrgEscrowPrivateKey } from '@/test-utils/org-escrow'
import {
  type KeyId,
  deviceBindHkdfInfo,
  ecdhKeyAlgorithm,
  initialKeyId,
  isMintableKeyId,
  isOrgEnvelopeShape,
} from '@shared/e2ee-types'

// ---------------------------------------------------------------------------
// In-memory key storage (replaces IndexedDB)
// ---------------------------------------------------------------------------

let storedKeyPair: StoredKeyPair | null = null
let storedAK: CryptoKey | null = null
const storedDEKs = new Map<KeyId, string>()
let storedPrimaryKeyId: KeyId | null = null
let storedKeyVersion: number | null = null
let storedKeyringAnchor: KeyringAnchor | null = null
let storedAKUnverified = false
let storedAKKeyVersion: number | null = null
const keyWrites = { ak: 0, dek: 0, primary: 0, version: 0, witness: 0 }
/** Simulates a persistent IndexedDB write failure inside `storeAK` (post-commit staging). */
let failStoreAK = false
/** Simulates a TRANSIENT storeAK failure: the next call throws, the one after succeeds. */
let failStoreAKOnce = false
/** Simulates a persistent failure staging wrapped DEKs (a crash right after the AK write). */
let failStageDEKs = false
/** The v1 CK a formerly-v1 device kept through the non-destructive db bump (THU-877). */
let storedLegacyCK: CryptoKey | null = null

// Capture the real module (spread into a fresh object — bun's mock.module mutates
// the live namespace in place, so only a value-copy survives) so afterAll can
// restore it. Without this the Map-backed stub below leaks globally and poisons
// crypto/key-storage.test.ts (real fake-indexeddb) into hangs. See testing.md §65.
const realKeyStorage = { ...(await import('@/crypto/key-storage')) }
afterAll(() => {
  mock.module('@/crypto/key-storage', () => realKeyStorage)
})

mock.module('@/crypto/key-storage', () => ({
  storeKeyPair: async (ecdhPriv: CryptoKey, ecdhPub: CryptoKey, mlkemPub: Uint8Array, mlkemSK: Uint8Array) => {
    storedKeyPair = {
      ecdhPrivateKey: ecdhPriv,
      ecdhPublicKey: ecdhPub,
      mlkemPublicKey: mlkemPub,
      mlkemSecretKey: mlkemSK,
    }
  },
  getKeyPair: async () => storedKeyPair,
  // One transaction in the real store: the AK, its sealed epoch and its pointer land together.
  storeAK: async (ak: CryptoKey, sealed: { keyVersion: number | null; primaryKeyId: KeyId }) => {
    keyWrites.ak += 1
    if (failStoreAK) {
      throw new Error('IndexedDB unavailable')
    }
    if (failStoreAKOnce) {
      failStoreAKOnce = false
      throw new Error('IndexedDB unavailable')
    }
    storedAK = ak
    storedAKKeyVersion = sealed.keyVersion ?? 0
    if (isMintableKeyId(sealed.primaryKeyId)) {
      storedPrimaryKeyId = sealed.primaryKeyId
    }
  },
  getAK: async () => storedAK,
  getAKKeyVersion: async () => storedAKKeyVersion,
  getLegacyCK: async () => storedLegacyCK,
  storeDEK: async (keyId: KeyId, wrapped: string) => {
    keyWrites.dek += 1
    storedDEKs.set(keyId, wrapped)
  },
  getDEK: async (keyId: KeyId) => storedDEKs.get(keyId) ?? null,
  stageWrappedDEKs: async (entries: Array<{ keyId: KeyId; wrappedKey: string }>) => {
    keyWrites.dek += 1
    if (failStageDEKs) {
      throw new Error('IndexedDB unavailable')
    }
    for (const entry of entries) {
      storedDEKs.set(entry.keyId, entry.wrappedKey)
    }
  },
  listDEKs: async () => [...storedDEKs].map(([keyId, wrappedKey]) => ({ keyId, wrappedKey })),
  // Must be stubbed like everything else. Omitting it left `applyKeyring`'s one
  // call bound to the REAL IndexedDB implementation while the rest of this
  // module was Map-backed, so the prune ran against fake-indexeddb and its
  // mirror of the server keyring was never observed here.
  pruneStagedDEKs: async (keepKeyIds: KeyId[]) => {
    keyWrites.dek += 1
    const keep = new Set(keepKeyIds)
    for (const keyId of [...storedDEKs.keys()]) {
      if (!keep.has(keyId)) {
        storedDEKs.delete(keyId)
      }
    }
  },
  storePrimaryKeyId: async (keyId: KeyId) => {
    keyWrites.primary += 1
    storedPrimaryKeyId = keyId
  },
  getPrimaryKeyId: async () => storedPrimaryKeyId,
  storeKeyVersion: async (version: number) => {
    keyWrites.version += 1
    storedKeyVersion = version
  },
  getKeyVersion: async () => storedKeyVersion,
  storeKeyringAnchor: async (anchor: KeyringAnchor) => {
    keyWrites.witness += 1
    storedKeyringAnchor = anchor
  },
  getKeyringAnchor: async () => storedKeyringAnchor,
  markAKUnverified: async () => {
    storedAKUnverified = true
  },
  isAKUnverified: async () => storedAKUnverified,
  clearAllKeys: async () => {
    storedAKUnverified = false
    storedKeyPair = null
    storedAK = null
    storedLegacyCK = null
    storedDEKs.clear()
    storedPrimaryKeyId = null
    storedKeyVersion = null
    storedKeyringAnchor = null
    storedAKKeyVersion = null
  },
}))

const {
  ensureSessionBound,
  registerThisDevice,
  getThisDeviceApprovalFingerprint,
  completeFirstDeviceSetup,
  buildOrgEnvelope,
  approveDevice,
  stageKeyring,
  checkApprovalAndUnwrap,
  recoverWithKey,
  requestV1RecoveryCode,
  unlockWithPasskey,
  enrollPasskey,
  removePasskeySlot,
  PasskeyAnchorError,
  rotateAccountKey,
  changeRecoveryPhrase,
  revokeDeviceAndRotate,
  isPinnedOrgEscrowKeyUsable,
  finishDeviceLockout,
  LockoutIncompleteError,
  RecoveryAnchorError,
  RecoveryContinuityError,
  PasskeyContinuityError,
  PasskeyContinuityUnsupportedError,
  PasskeyMismatchError,
  UnverifiedAccountKeyError,
  migratePasskeyContinuity,
  MissingRecoverySlotError,
  RotationStaleError,
  StepUpVerificationError,
  V1UpgradeRaceError,
  AKAnchorError,
  refreshAK,
  migrateToV2,
  followToV2,
  ensureV2Encryption,
  handleFullWipe,
} = await import('./encryption')
const { codec, parseWireValue, resetCodecState } = await import('@/db/encryption')

// ---------------------------------------------------------------------------
// Stateful fake backend
// ---------------------------------------------------------------------------

type MetaState = {
  canaryIv: string | null
  canaryCtext: string | null
  kdfSalt: string | null
  signingPublicKey: string | null
  recoveryEcdhPublicKey: string | null
  recoveryMlkemPublicKey: string | null
  recoveryWrappedAk: string | null
  recoveryAttestation: string | null
  recoveryContinuity?: string | null
  passkeyCredentialId?: string | null
  passkeyEcdhPublicKey?: string | null
  passkeyMlkemPublicKey?: string | null
  passkeyWrappedAk?: string | null
  passkeyAttestation?: string | null
  passkeyContinuity?: string | null
  keyVersion: number
  primaryKeyId: KeyId
  schemeVersion: 1 | 2
}

/** Pull the passkey slot off a rotate body — absent fields clear it, like the server. */
const passkeySlotFrom = (body: Record<string, unknown>) => ({
  passkeyCredentialId: (body.passkeyCredentialId as string | undefined) ?? null,
  passkeyEcdhPublicKey: (body.passkeyEcdhPublicKey as string | undefined) ?? null,
  passkeyMlkemPublicKey: (body.passkeyMlkemPublicKey as string | undefined) ?? null,
  passkeyWrappedAk: (body.passkeyWrappedAK as string | undefined) ?? null,
  passkeyAttestation: (body.passkeyAttestation as string | undefined) ?? null,
})

/** Pull the recovery slot off a request body into its stored shape. */
const recoverySlotFrom = (
  body: Record<string, unknown>,
): Pick<
  MetaState,
  'recoveryEcdhPublicKey' | 'recoveryMlkemPublicKey' | 'recoveryWrappedAk' | 'recoveryAttestation'
> => ({
  recoveryEcdhPublicKey: (body.recoveryEcdhPublicKey as string | undefined) ?? null,
  recoveryMlkemPublicKey: (body.recoveryMlkemPublicKey as string | undefined) ?? null,
  recoveryWrappedAk: (body.recoveryWrappedAK as string | undefined) ?? null,
  recoveryAttestation: (body.recoveryAttestation as string | undefined) ?? null,
})

type FakeServer = {
  metadata: MetaState | null
  envelopes: Map<string, string>
  wrappedKeys: Map<KeyId, string>
  deviceTrusted: Map<string, boolean>
  /** Public keys per device — absent means "cannot hold an envelope" (bridge, v1 device). */
  devicePublicKeys: Map<string, { publicKey: string; mlkemPublicKey: string }>
  upgradeConflict: boolean
  /** Applied when /upgrade returns 409 — simulates the winning migrator's committed v2 state. */
  winner?: { metadata: MetaState; envelopes: Map<string, string>; wrappedKeys: Map<KeyId, string> }
  rotateStatus: number
  /** `METHOD /path` of every request, in order — lets a test assert nothing was called. */
  requests: string[]
  /** Operator escrow config served by GET /encryption/org-key (THU-804). */
  orgEscrow: { enabled: boolean; publicKey: string | null }
  /** `orgEnvelope` from the last bootstrap/rotate/upgrade body — null when the field was omitted. */
  lastOrgEnvelope: string | null
  /** Device this session is bound to (THU-873) — set only by a completed bind handshake. */
  boundDeviceId: string | null
  /** Nonce the last bind-challenge sealed, so a test can assert it never leaked. */
  lastBindNonce: string | null
  /** `possessionProof` the last step-up code request carried, if any. */
  lastStepUpProof?: string
  /** Status GET /devices/me/envelope answers with, instead of serving the envelope. */
  failEnvelopeFetchWith?: number
  /** Status an envelope POST answers with AFTER committing it: a lost response. */
  loseEnvelopePostWith?: number
  /** Serve metadata the way a backend without the `passkey_continuity` column does. */
  omitPasskeyContinuity?: boolean
  fetch: (input: Request) => Promise<Response>
}

/**
 * Mirror of the BACKEND seal (`backend/src/lib/device-bind.ts`) so the fake
 * server can answer a bind challenge the way production does — the client half
 * under test then has to really open it with the device's private key.
 */
const sealForDevice = async (devicePublicKeyBase64: string, nonce: string) => {
  const devicePublicKey = await crypto.subtle.importKey(
    'raw',
    base64ToUint8Array(devicePublicKeyBase64),
    ecdhKeyAlgorithm,
    false,
    [],
  )
  const ephemeral = await crypto.subtle.generateKey(ecdhKeyAlgorithm, false, ['deriveBits'])
  const ephemeralRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey))
  const shared = await crypto.subtle.deriveBits(
    { name: ecdhKeyAlgorithm.name, public: devicePublicKey },
    ephemeral.privateKey,
    256,
  )
  const hkdfKey = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const sealingKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: ephemeralRaw as BufferSource,
      info: new TextEncoder().encode(deviceBindHkdfInfo),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, sealingKey, new TextEncoder().encode(nonce))
  return {
    ephemeral_public_key: uint8ArrayToBase64(ephemeralRaw),
    iv: uint8ArrayToBase64(iv),
    ciphertext: uint8ArrayToBase64(new Uint8Array(ciphertext)),
  }
}

const jsonResponse = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

const createFakeServer = (): FakeServer => {
  const server: FakeServer = {
    metadata: null,
    envelopes: new Map(),
    wrappedKeys: new Map(),
    deviceTrusted: new Map(),
    devicePublicKeys: new Map(),
    upgradeConflict: false,
    rotateStatus: 200,
    requests: [],
    orgEscrow: { enabled: false, publicKey: null },
    lastOrgEnvelope: null,
    boundDeviceId: null,
    lastBindNonce: null,
    fetch: async () => jsonResponse({}),
  }

  let nonceCounter = 0

  server.fetch = async (input: Request): Promise<Response> => {
    const url = new URL(input.url)
    const path = url.pathname
    const method = input.method
    const callerDeviceId = input.headers.get('x-device-id') ?? ''
    server.requests.push(`${method} ${path}`)
    let body: Record<string, unknown> | null = null
    try {
      body = (await input.json()) as Record<string, unknown>
    } catch {
      // GET requests have no body
    }

    const metaResponse = () => {
      if (!server.metadata) {
        return jsonResponse({ error: 'not set up' }, 404)
      }
      const served = {
        canary_iv: server.metadata.canaryIv,
        canary_ctext: server.metadata.canaryCtext,
        kdf_salt: server.metadata.kdfSalt,
        signing_public_key: server.metadata.signingPublicKey,
        recovery_ecdh_public_key: server.metadata.recoveryEcdhPublicKey,
        recovery_mlkem_public_key: server.metadata.recoveryMlkemPublicKey,
        recovery_wrapped_ak: server.metadata.recoveryWrappedAk,
        recovery_attestation: server.metadata.recoveryAttestation,
        recovery_continuity: server.metadata.recoveryContinuity ?? null,
        passkey_credential_id: server.metadata.passkeyCredentialId ?? null,
        passkey_ecdh_public_key: server.metadata.passkeyEcdhPublicKey ?? null,
        passkey_mlkem_public_key: server.metadata.passkeyMlkemPublicKey ?? null,
        passkey_wrapped_ak: server.metadata.passkeyWrappedAk ?? null,
        passkey_attestation: server.metadata.passkeyAttestation ?? null,
        passkey_continuity: server.metadata.passkeyContinuity ?? null,
        key_version: server.metadata.keyVersion,
        primary_key_id: server.metadata.primaryKeyId,
        scheme_version: server.metadata.schemeVersion,
      }
      const { passkey_continuity: _absentOnOldBackends, ...withoutPasskeySeal } = served
      return jsonResponse(server.omitPasskeyContinuity ? withoutPasskeySeal : served)
    }

    if (path === '/devices' && method === 'POST') {
      const deviceId = body!.deviceId as string
      if (!server.deviceTrusted.has(deviceId)) {
        server.deviceTrusted.set(deviceId, false)
      }
      server.devicePublicKeys.set(deviceId, {
        publicKey: body!.publicKey as string,
        mlkemPublicKey: body!.mlkemPublicKey as string,
      })
      return jsonResponse({ trusted: false })
    }
    if (path === '/devices/me/envelope' && method === 'GET') {
      if (server.failEnvelopeFetchWith) {
        return jsonResponse({ error: 'envelope fetch failed' }, server.failEnvelopeFetchWith)
      }
      const env = server.envelopes.get(callerDeviceId)
      if (!env) {
        return jsonResponse({ error: 'not found' }, 404)
      }
      return jsonResponse({
        trusted: server.deviceTrusted.get(callerDeviceId) ?? false,
        wrappedCK: env,
        attestation: seededDeviceAttestations.get(callerDeviceId) ?? null,
      })
    }
    if (path.endsWith('/envelope') && method === 'POST') {
      const deviceId = decodeURIComponent(path.split('/')[2])
      server.envelopes.set(deviceId, body!.wrappedCK as string)
      seededDeviceAttestations.set(deviceId, body!.attestation as string)
      server.deviceTrusted.set(deviceId, true)
      if (body!.canaryIv) {
        server.lastOrgEnvelope = (body!.orgEnvelope as string | undefined) ?? null
        // Bootstrap: create metadata + initial keyring atomically.
        server.metadata = {
          canaryIv: body!.canaryIv as string,
          canaryCtext: body!.canaryCtext as string,
          kdfSalt: body!.kdfSalt as string,
          signingPublicKey: body!.signingPublicKey as string,
          ...recoverySlotFrom(body!),
          recoveryContinuity: (body!.recoveryContinuity as string | undefined) ?? null,
          keyVersion: 1,
          primaryKeyId: '0',
          schemeVersion: 2,
        }
        for (const entry of (body!.wrappedKeys as Array<{ keyId: KeyId; wrappedKey: string }>) ?? []) {
          server.wrappedKeys.set(entry.keyId, entry.wrappedKey)
        }
      }
      if (server.loseEnvelopePostWith) {
        return jsonResponse({ error: 'response lost' }, server.loseEnvelopePostWith)
      }
      return jsonResponse({ trusted: true })
    }
    if (path === '/devices/me/bind-challenge' && method === 'GET') {
      const keys = server.devicePublicKeys.get(callerDeviceId)
      if (!keys) {
        return jsonResponse({ error: 'Device not found' }, 404)
      }
      const nonce = `bind-nonce-${++nonceCounter}`
      server.lastBindNonce = nonce
      return jsonResponse({
        sealed: await sealForDevice(keys.publicKey, nonce),
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      })
    }
    if (path === '/devices/me/bind' && method === 'POST') {
      if (body!.nonce !== server.lastBindNonce) {
        return jsonResponse({ error: 'Invalid or expired bind nonce' }, 403)
      }
      server.boundDeviceId = body!.deviceId as string
      return jsonResponse({ deviceId: server.boundDeviceId })
    }
    if (path === '/encryption/canary' && method === 'GET') {
      return metaResponse()
    }
    if (path === '/encryption/org-key' && method === 'GET') {
      const { enabled, publicKey } = server.orgEscrow
      return jsonResponse({ enabled, publicKey, fingerprint: publicKey ? 'test-fingerprint' : null })
    }
    if (path === '/encryption/envelope-targets' && method === 'GET') {
      // Mirrors the server predicate: trusted, non-revoked, both public keys present.
      const targets = [...server.deviceTrusted]
        .filter(([, trusted]) => trusted)
        .flatMap(([deviceId]) => {
          const keys = server.devicePublicKeys.get(deviceId)
          return keys
            ? [
                {
                  device_id: deviceId,
                  public_key: keys.publicKey,
                  mlkem_public_key: keys.mlkemPublicKey,
                  // Real signature from the seeded epoch, like the recovery one:
                  // a stub would make every rotation fail the device-anchor check
                  // rather than exercise it.
                  attestation: seededDeviceAttestations.get(deviceId) ?? null,
                },
              ]
            : []
        })
      return jsonResponse({ devices: targets })
    }
    if (path === '/encryption/keys' && method === 'GET') {
      return jsonResponse({ keys: [...server.wrappedKeys].map(([key_id, wrapped_key]) => ({ key_id, wrapped_key })) })
    }
    if (path.startsWith('/encryption/keys/') && method === 'GET') {
      const keyId = decodeURIComponent(path.slice('/encryption/keys/'.length))
      const wrapped = server.wrappedKeys.get(keyId)
      return wrapped ? jsonResponse({ key_id: keyId, wrapped_key: wrapped }) : jsonResponse({ error: 'not found' }, 404)
    }
    if (path === '/encryption/challenge' && method === 'GET') {
      nonceCounter += 1
      return jsonResponse({ nonce: `nonce-${nonceCounter}`, expires_at: new Date(Date.now() + 300_000).toISOString() })
    }
    if (path === '/encryption/rotate' && method === 'POST') {
      if (server.rotateStatus !== 200) {
        return jsonResponse({ error: 'stale' }, server.rotateStatus)
      }
      server.lastOrgEnvelope = (body!.orgEnvelope as string | undefined) ?? null
      for (const env of body!.envelopes as Array<{ deviceId: string; wrappedCK: string; attestation: string }>) {
        server.envelopes.set(env.deviceId, env.wrappedCK)
        // The real server stores the re-signed attestation with the envelope, so
        // the next rotation verifies against this epoch.
        seededDeviceAttestations.set(env.deviceId, env.attestation)
      }
      // A rotation may mint one new primary DEK (THU-871). Mirror the server's
      // conflict check: a key_id that already exists aborts the whole rotation,
      // it is never silently swallowed.
      const newPrimaryKey = body!.newPrimaryKey as { keyId: KeyId; wrappedKey: string } | undefined
      if (newPrimaryKey && server.wrappedKeys.has(newPrimaryKey.keyId)) {
        return jsonResponse({ error: `key_id '${newPrimaryKey.keyId}' already exists — mint aborted` }, 409)
      }
      server.wrappedKeys.clear()
      for (const entry of body!.wrappedKeys as Array<{ keyId: KeyId; wrappedKey: string }>) {
        server.wrappedKeys.set(entry.keyId, entry.wrappedKey)
      }
      if (newPrimaryKey) {
        server.wrappedKeys.set(newPrimaryKey.keyId, newPrimaryKey.wrappedKey)
      }
      // Like the server: the stored seal survives a same-key rotation and is
      // replaced only when the recovery keys change.
      const recoveryChanged =
        server.metadata!.recoveryEcdhPublicKey !== body!.recoveryEcdhPublicKey ||
        server.metadata!.recoveryMlkemPublicKey !== body!.recoveryMlkemPublicKey
      const recoveryContinuity = recoveryChanged
        ? ((body!.recoveryContinuity as string | undefined) ?? null)
        : server.metadata!.recoveryContinuity
      server.metadata = {
        ...server.metadata!,
        ...(newPrimaryKey ? { primaryKeyId: newPrimaryKey.keyId } : {}),
        recoveryContinuity,
        canaryIv: body!.canaryIv as string,
        canaryCtext: body!.canaryCtext as string,
        kdfSalt: body!.kdfSalt as string,
        signingPublicKey: body!.signingPublicKey as string,
        ...recoverySlotFrom(body!),
        ...passkeySlotFrom(body!),
        // Like the server: no slot clears the seal, changed slot keys store the
        // sent one, unchanged keys keep the stored one.
        passkeyContinuity: !body!.passkeyCredentialId
          ? null
          : body!.passkeyCredentialId === server.metadata!.passkeyCredentialId &&
              body!.passkeyEcdhPublicKey === server.metadata!.passkeyEcdhPublicKey &&
              body!.passkeyMlkemPublicKey === server.metadata!.passkeyMlkemPublicKey
            ? server.metadata!.passkeyContinuity
            : ((body!.passkeyContinuity as string | undefined) ?? null),
        keyVersion: server.metadata!.keyVersion + 1,
      }
      return jsonResponse({ key_version: server.metadata.keyVersion })
    }
    if (path === '/encryption/step-up/request' && method === 'POST') {
      server.lastStepUpProof = body?.possessionProof as string | undefined
      return jsonResponse({ ok: true })
    }
    if (path === '/encryption/upgrade' && method === 'POST') {
      if (server.upgradeConflict) {
        if (server.winner) {
          server.metadata = server.winner.metadata
          server.envelopes = server.winner.envelopes
          server.wrappedKeys = server.winner.wrappedKeys
        }
        return jsonResponse({ error: 'already migrated' }, 409)
      }
      // Like the backend: an untrusted caller needs the emailed code, and is
      // trusted by the same commit.
      if (!server.deviceTrusted.get(callerDeviceId)) {
        if (body!.stepUpOtp !== validStepUpOtp) {
          return jsonResponse({ error: 'step-up', code: body!.stepUpOtp ? 'step_up_invalid' : 'step_up_required' }, 403)
        }
        server.deviceTrusted.set(callerDeviceId, true)
      }
      server.lastOrgEnvelope = (body!.orgEnvelope as string | undefined) ?? null
      for (const entry of body!.wrappedKeys as Array<{ keyId: KeyId; wrappedKey: string }>) {
        server.wrappedKeys.set(entry.keyId, entry.wrappedKey)
      }
      for (const env of body!.envelopes as Array<{ deviceId: string; wrappedCK: string; attestation: string }>) {
        server.envelopes.set(env.deviceId, env.wrappedCK)
        seededDeviceAttestations.set(env.deviceId, env.attestation)
      }
      // Like `flipSchemeToV2`, the flip bumps the v1 key_version.
      const keyVersion = (server.metadata?.keyVersion ?? 0) + 1
      server.metadata = {
        canaryIv: body!.canaryIv as string,
        canaryCtext: body!.canaryCtext as string,
        kdfSalt: body!.kdfSalt as string,
        signingPublicKey: body!.signingPublicKey as string,
        ...recoverySlotFrom(body!),
        recoveryContinuity: (body!.recoveryContinuity as string | undefined) ?? null,
        keyVersion,
        primaryKeyId: body!.primaryKeyId as KeyId,
        schemeVersion: 2,
      }
      return jsonResponse({ key_version: keyVersion, scheme_version: 2 })
    }
    return jsonResponse({})
  }

  return server
}

const clientFor = (server: FakeServer): HttpClient =>
  createAuthenticatedClient('http://test-api.local', getAuthToken, {
    fetch: server.fetch as unknown as typeof fetch,
  })

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const testUserId = 'test-user'
/** The code the fake server accepts for a step-up-gated upgrade. */
const validStepUpOtp = '12345678'
const deviceIdKey = 'thunderbolt_device_id'
const authTokenKey = 'thunderbolt_auth_token'

// One derivation shared by every seeded fixture: PBKDF2-SHA512 at 600k
// iterations is far too slow to repeat per test, and no seeded-account test
// needs a distinct phrase.
const fixtureRecoverySalt = generateKdfSalt()
const fixtureRecoveryKeyPair = await deriveRecoveryKeyPairFromSeed(new Uint8Array(32).fill(7), fixtureRecoverySalt)
// A fully random salt, as minted before the continuity seal existed.
const legacyRecoverySalt = uint8ArrayToBase64(crypto.getRandomValues(new Uint8Array(32)))
const legacyRecoveryKeyPair = await deriveRecoveryKeyPairFromSeed(new Uint8Array(32).fill(7), legacyRecoverySalt)

/** Unwrap this device's staged envelope into the account AK (test convenience). */
const unwrapDeviceAK = async (server: FakeServer): Promise<CryptoKey> =>
  (
    await unwrapAK(
      server.envelopes.get('test-device-id')!,
      storedKeyPair!.ecdhPrivateKey,
      storedKeyPair!.mlkemSecretKey,
    )
  ).ak

const generateFullKeyPair = async (): Promise<StoredKeyPair> => {
  const ecdhKeyPair = await generateKeyPair()
  const mlkemKeyPair = generateMlKemKeyPair()
  return {
    ecdhPrivateKey: ecdhKeyPair.privateKey,
    ecdhPublicKey: ecdhKeyPair.publicKey,
    mlkemPublicKey: mlkemKeyPair.publicKey,
    mlkemSecretKey: mlkemKeyPair.secretKey,
  }
}

/**
 * Device attestations minted by the most recent `seedV2Account`, keyed by device
 * id. Module-level for the same reason `fixtureRecoveryKeyPair` is: all 28 call
 * sites want the helper's current signature, and the attestation they need is
 * whatever the seeded epoch's canary key signed.
 */
const seededDeviceAttestations = new Map<string, string>()

const deviceKeysFor = async (kp: StoredKeyPair, id: string) => ({
  id,
  publicKey: await exportPublicKey(kp.ecdhPublicKey),
  mlkemPublicKey: exportMlKemPublicKey(kp.mlkemPublicKey),
  // Signed for real by `seedV2Account`, for the same reason the recovery
  // attestation is: a stub would make every rotation fail the device-anchor
  // check instead of exercising it.
  attestation: seededDeviceAttestations.get(id) ?? null,
})

/** Seed a full v2 account (AK + keyring incl. a `"v1"` slot + canary + envelope). */
const seedV2Account = async (
  server: FakeServer,
  kp: StoredKeyPair,
  legacyCK: CryptoKey,
  extraDekIds: KeyId[] = [],
): Promise<CryptoKey> => {
  const ak = await generateAK(true)
  const { wrappedKey: w0, dek: dek0 } = await mintDEK(ak, '0')
  server.wrappedKeys.set('0', w0)
  server.wrappedKeys.set('v1', await wrapDEK(legacyCK, ak, 'v1'))
  for (const id of extraDekIds) {
    const { wrappedKey } = await mintDEK(ak, id)
    server.wrappedKeys.set(id, wrappedKey)
  }
  const { canaryIv, canaryCtext, canaryKey } = await mintCanary(ak, testUserId)
  const { publicKeySpki } = await deriveSigningKeyPair(canaryKey)
  server.envelopes.set('test-device-id', await wrapAK(ak, kp.ecdhPublicKey, kp.mlkemPublicKey, '0', 1))
  server.deviceTrusted.set('test-device-id', true)
  server.devicePublicKeys.set('test-device-id', {
    publicKey: await exportPublicKey(kp.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(kp.mlkemPublicKey),
  })
  seededDeviceAttestations.clear()
  seededDeviceAttestations.set(
    'test-device-id',
    await signDeviceAttestation(canaryKey, {
      userId: testUserId,
      deviceId: 'test-device-id',
      ecdhPublicKey: await exportPublicKey(kp.ecdhPublicKey),
      mlkemPublicKey: exportMlKemPublicKey(kp.mlkemPublicKey),
    }),
  )
  // Signed for real with this epoch's canary secret, exactly as a live setup
  // would (THU-865) — a stubbed value here would make every rotation test fail
  // the anchor check instead of exercising it.
  const recoveryEcdhPublicKey = await exportPublicKey(fixtureRecoveryKeyPair.ecdhPublicKey)
  const recoveryMlkemPublicKey = exportMlKemPublicKey(fixtureRecoveryKeyPair.mlkemPublicKey)
  server.metadata = {
    canaryIv,
    canaryCtext,
    kdfSalt: fixtureRecoverySalt,
    signingPublicKey: publicKeySpki,
    recoveryEcdhPublicKey,
    recoveryMlkemPublicKey,
    recoveryWrappedAk: await wrapAK(
      ak,
      fixtureRecoveryKeyPair.ecdhPublicKey,
      fixtureRecoveryKeyPair.mlkemPublicKey,
      '0',
      1,
    ),
    recoveryAttestation: await signRecoveryAttestation(canaryKey, {
      userId: testUserId,
      kdfSalt: fixtureRecoverySalt,
      recoveryEcdhPublicKey,
      recoveryMlkemPublicKey,
    }),
    recoveryContinuity: await sealRecoveryContinuity(dek0, fixtureRecoveryKeyPair.continuityKey, testUserId),
    keyVersion: 1,
    primaryKeyId: '0',
    schemeVersion: 2,
  }
  return ak
}

/** Wipe this device the way a server-forced revocation does, leaving a fresh device id. */
const wipeAsRevoked = async () => {
  await handleFullWipe()
  localStorage.setItem(deviceIdKey, 'recovered-device-id')
}

/** A refused unlock leaves the wiped device holding nothing and trusted by nobody. */
const expectNothingAdopted = (server: FakeServer) => {
  expect(storedAK).toBeNull()
  expect(storedKeyringAnchor).toBeNull()
  expect(storedPrimaryKeyId).toBeNull()
  expect(storedAKUnverified).toBe(false)
  expect(server.envelopes.has('recovered-device-id')).toBe(false)
  expect(server.deviceTrusted.get('recovered-device-id')).not.toBe(true)
  expect(server.requests.some((request) => request.startsWith('POST /devices/recovered-device-id/envelope'))).toBe(
    false,
  )
}

/**
 * Write a passkey slot for `ak` straight into the fake server, in the legacy or
 * the sealed format, with a real attestation from the seeded epoch. `seal`
 * overrides the stored `passkeyContinuity`; by default a sealed slot gets a valid
 * seal and a legacy slot gets none.
 */
const seedPasskeySlot = async (
  server: FakeServer,
  ak: CryptoKey,
  credentialId: string,
  prfOutput: Uint8Array,
  format: 'legacy' | 'sealed',
  seal?: string | null,
) => {
  const metadata = server.metadata!
  const keys = format === 'sealed' ? await deriveSealedPasskeyKeyPair(prfOutput) : await derivePasskeyKeyPair(prfOutput)
  const canaryKey = await unwrapCanaryKey(ak, testUserId, metadata.canaryIv!, metadata.canaryCtext!)
  const passkeyEcdhPublicKey = await exportPublicKey(keys.ecdhPublicKey)
  const passkeyMlkemPublicKey = exportMlKemPublicKey(keys.mlkemPublicKey)
  const dek0 = await unwrapDEK(server.wrappedKeys.get(initialKeyId)!, ak, initialKeyId)
  const defaultSeal =
    format === 'sealed'
      ? await sealPasskeyContinuity(
          dek0,
          (await deriveSealedPasskeyKeyPair(prfOutput)).continuityKey,
          testUserId,
          credentialId,
        )
      : null
  Object.assign(metadata, {
    passkeyCredentialId: credentialId,
    passkeyEcdhPublicKey,
    passkeyMlkemPublicKey,
    passkeyWrappedAk: await wrapAK(ak, keys.ecdhPublicKey, keys.mlkemPublicKey, initialKeyId, metadata.keyVersion),
    passkeyAttestation: await signPasskeyAttestation(canaryKey, {
      userId: testUserId,
      credentialId,
      passkeyEcdhPublicKey,
      passkeyMlkemPublicKey,
    }),
    passkeyContinuity: seal === undefined ? defaultSeal : seal,
  })
  return { dek0 }
}

/** Build a v1 (legacy) account: an AES-GCM CK, a no-AAD v1 canary, and a v1 envelope. */
const seedV1Account = async (
  server: FakeServer,
  kp: StoredKeyPair,
): Promise<{ legacyCK: CryptoKey; v1Secret: string }> => {
  const legacyCK = await generateDEK(true)
  const v1Secret = 'legacy-secret-abc'
  const { iv, ciphertext } = await encrypt(`thunderbolt-canary-v1:${v1Secret}`, legacyCK)
  server.metadata = {
    canaryIv: iv,
    canaryCtext: ciphertext,
    kdfSalt: null,
    signingPublicKey: null,
    recoveryEcdhPublicKey: null,
    recoveryMlkemPublicKey: null,
    recoveryWrappedAk: null,
    recoveryAttestation: null,
    keyVersion: 1,
    primaryKeyId: '0',
    schemeVersion: 1,
  }
  server.envelopes.set('test-device-id', await wrapLegacyCK(legacyCK, kp.ecdhPublicKey, kp.mlkemPublicKey))
  server.deviceTrusted.set('test-device-id', true)
  server.devicePublicKeys.set('test-device-id', {
    publicKey: await exportPublicKey(kp.ecdhPublicKey),
    mlkemPublicKey: exportMlKemPublicKey(kp.mlkemPublicKey),
  })
  return { legacyCK, v1Secret }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('encryption service (v2)', () => {
  beforeEach(() => {
    localStorage.setItem(deviceIdKey, 'test-device-id')
    Object.assign(keyWrites, { ak: 0, dek: 0, primary: 0, version: 0, witness: 0 })
    localStorage.setItem(authTokenKey, 'test-token')
    setCachedSession({ user: { id: testUserId }, session: { expiresAt: new Date(Date.now() + 3_600_000) } })
    storedKeyPair = null
    storedAK = null
    storedLegacyCK = null
    storedDEKs.clear()
    storedPrimaryKeyId = null
    storedKeyVersion = null
    storedKeyringAnchor = null
    storedAKUnverified = false
    storedAKKeyVersion = null
    failStageDEKs = false
    failStoreAK = false
    failStoreAKOnce = false
    clearRecoveryPhrasePending()
  })

  afterEach(() => {
    failStageDEKs = false
    failStoreAK = false
    failStoreAKOnce = false
    clearRecoveryPhrasePending()
    localStorage.removeItem(deviceIdKey)
    localStorage.removeItem(authTokenKey)
    clearCachedSession()
  })

  describe('account and reset ownership', () => {
    /** Hold one successful response after the server has finished processing it. */
    const delayedClient = (server: FakeServer, path: string) => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const client = createAuthenticatedClient('http://test-api.local', getAuthToken, {
        fetch: (async (request: Request) => {
          const response = await server.fetch(request)
          if (new URL(request.url).pathname === path) {
            entered.resolve()
            await release.promise
          }
          return response
        }) as typeof fetch,
      })
      return { client, entered: entered.promise, release: release.resolve }
    }

    it('refuses encrypted sync before making requests when Web Locks is unavailable', async () => {
      const server = createFakeServer()
      const previous = navigator.locks
      try {
        Object.defineProperty(navigator, 'locks', { configurable: true, value: {} })
        await expect(registerThisDevice(clientFor(server))).rejects.toThrow(
          'Encrypted sync requires Web Locks in a secure context',
        )
        await expect(ensureV2Encryption(clientFor(server))).rejects.toThrow(
          'Encrypted sync requires Web Locks in a secure context',
        )
        expect(server.requests).toEqual([])
        expect(keyWrites).toEqual({ ak: 0, dek: 0, primary: 0, version: 0, witness: 0 })
      } finally {
        Object.defineProperty(navigator, 'locks', { configurable: true, value: previous })
      }
    })

    for (const [name, run] of Object.entries({
      stageKeyring,
      refreshAK,
      checkApprovalAndUnwrap,
      followToV2,
      ensureV2Encryption,
    })) {
      it(`discards ${name} results after the key-store lifetime ends`, async () => {
        const server = createFakeServer()
        storedKeyPair = await generateFullKeyPair()
        await seedV2Account(server, storedKeyPair, await generateDEK(true))
        const delayed = delayedClient(
          server,
          name === 'refreshAK' || name === 'checkApprovalAndUnwrap' ? '/devices/me/envelope' : '/encryption/canary',
        )
        const pending = run(delayed.client)
        const outcome = pending.then(
          () => null,
          (error: unknown) => error,
        )
        await delayed.entered
        invalidateEncryptionOperations()
        delayed.release()
        expect(await outcome).toBeInstanceOf(EncryptionOperationCancelledError)
        expect(keyWrites).toEqual({ ak: 0, dek: 0, primary: 0, version: 0, witness: 0 })
      })
    }

    it('releases the writer lock on reset even if the old transport never settles', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV2Account(server, storedKeyPair, await generateDEK(true))
      const delayed = delayedClient(server, '/devices/me/envelope')
      const result = refreshAK(delayed.client).then(
        () => null,
        (error: unknown) => error,
      )
      await delayed.entered
      invalidateEncryptionOperations()
      // This must complete before the transport is released, so cleanup can wipe keys.
      await withKeyStoreLock(async () => {})
      expect(await result).toBeInstanceOf(EncryptionOperationCancelledError)
      delayed.release()
      await Promise.resolve()
      expect(keyWrites).toEqual({ ak: 0, dek: 0, primary: 0, version: 0, witness: 0 })
    })

    it('serializes foreground refresh behind background staging of the same vault', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV2Account(server, storedKeyPair, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const delayed = delayedClient(server, '/encryption/canary')
      const staging = stageKeyring(delayed.client)
      await delayed.entered
      const requests = [...server.requests]
      const refreshing = refreshAK(clientFor(server))
      await Promise.resolve()
      expect(server.requests).toEqual(requests)
      delayed.release()
      await Promise.all([staging, refreshing])
      expect(server.requests).toContain('GET /devices/me/envelope')
      expect(storedKeyVersion).toBe(server.metadata!.keyVersion)
      expect(await unwrapDEK(storedDEKs.get('0')!, storedAK!, '0')).toBeDefined()
    })

    it('rejects queued operations from a reset lifetime without beginning their requests', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV2Account(server, storedKeyPair, await generateDEK(true))
      const delayed = delayedClient(server, '/encryption/canary')
      const staging = stageKeyring(delayed.client).then(
        () => null,
        (error: unknown) => error,
      )
      await delayed.entered
      const requests = [...server.requests]
      const refreshing = refreshAK(clientFor(server)).then(
        () => null,
        (error: unknown) => error,
      )
      invalidateEncryptionOperations()
      delayed.release()
      expect(await staging).toBeInstanceOf(EncryptionOperationCancelledError)
      expect(await refreshing).toBeInstanceOf(EncryptionOperationCancelledError)
      expect(server.requests).toEqual(requests)
    })

    it('refuses a previous account response even without an explicit store reset', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV2Account(server, storedKeyPair, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const writes = { ...keyWrites }
      const delayed = delayedClient(server, '/encryption/canary')
      const pending = stageKeyring(delayed.client)
      const outcome = pending.then(
        () => null,
        (error: unknown) => error,
      )
      await delayed.entered
      setCachedSession({
        user: { id: 'replacement-account' },
        session: { expiresAt: new Date(Date.now() + 3_600_000) },
      })
      delayed.release()
      expect(await outcome).toBeInstanceOf(EncryptionOperationCancelledError)
      expect(keyWrites).toEqual(writes)
    })

    it('does not restore old account keys or run repair after a committed rotation returns late', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV2Account(server, storedKeyPair, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const writes = { ...keyWrites }
      const delayed = delayedClient(server, '/encryption/rotate')
      const pending = changeRecoveryPhrase(delayed.client, {
        listTrustedDevices: async () => [await deviceKeysFor(storedKeyPair!, 'test-device-id')],
      })
      const outcome = pending.then(
        () => null,
        (error: unknown) => error,
      )
      await delayed.entered
      const requests = [...server.requests]
      invalidateEncryptionOperations()
      delayed.release()
      expect(await outcome).toBeInstanceOf(EncryptionOperationCancelledError)
      expect(server.requests).toEqual(requests)
      expect(keyWrites).toEqual(writes)
    })

    it('does not restore keys or publish a phrase after a committed migration returns late', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV1Account(server, storedKeyPair)
      const delayed = delayedClient(server, '/encryption/upgrade')
      const pending = migrateToV2(delayed.client)
      const outcome = pending.then(
        () => null,
        (error: unknown) => error,
      )
      await delayed.entered
      invalidateEncryptionOperations()
      delayed.release()
      expect(await outcome).toBeInstanceOf(EncryptionOperationCancelledError)
      expect(keyWrites).toEqual({ ak: 0, dek: 0, primary: 0, version: 0, witness: 0 })
    })
  })

  describe('ensureSessionBound (THU-873)', () => {
    it('opens the sealed challenge and binds the session to this device', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      // The device is registered, so the server holds its public key to seal to —
      // the state a returning device is in after its session expired.
      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(storedKeyPair.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(storedKeyPair.mlkemPublicKey),
      })

      await ensureSessionBound(clientFor(server))

      expect(server.boundDeviceId).toBe('test-device-id')
    })

    it('does nothing when this device holds no key pair', async () => {
      // Never registered: there is no private key to prove possession with, and
      // registration will link the session anyway.
      const server = createFakeServer()

      await ensureSessionBound(clientFor(server))

      expect(server.requests).toEqual([])
      expect(server.boundDeviceId).toBeNull()
    })

    it('sends no bind request when signed out', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      localStorage.removeItem(authTokenKey)

      await ensureSessionBound(clientFor(server))

      expect(server.requests).toEqual([])
    })

    it('binds an SSO session, which has a cookie instead of a token', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(storedKeyPair.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(storedKeyPair.mlkemPublicKey),
      })
      localStorage.removeItem(authTokenKey)
      const previous = useConfigStore.getState().config
      useConfigStore.setState({ config: { ...previous, authMode: 'oidc' } })
      try {
        await ensureSessionBound(clientFor(server))
      } finally {
        useConfigStore.setState({ config: previous })
      }

      expect(server.boundDeviceId).toBe('test-device-id')
    })

    it('binds once per credential, not once per call', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(storedKeyPair.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(storedKeyPair.mlkemPublicKey),
      })
      const client = clientFor(server)

      await ensureSessionBound(client)
      const afterFirst = server.requests.length
      await ensureSessionBound(client)

      // App init and the session-change effect both call this; the second is a
      // no-op rather than a second handshake.
      expect(server.requests.length).toBe(afterFirst)

      // A new bearer means a new (unbound) session, so it binds again.
      localStorage.setItem(authTokenKey, 'a-fresh-session-token')
      await ensureSessionBound(client)
      expect(server.requests.length).toBeGreaterThan(afterFirst)
    })

    it('shares one handshake between concurrent callers', async () => {
      const server = createFakeServer()
      localStorage.setItem(authTokenKey, 'concurrent-session-token')
      storedKeyPair = await generateFullKeyPair()
      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(storedKeyPair.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(storedKeyPair.mlkemPublicKey),
      })
      const client = clientFor(server)

      // The session-change effect and a re-authentication flow both bind right
      // after a new sign-in; two challenges at once would race each other.
      await Promise.all([ensureSessionBound(client), ensureSessionBound(client)])

      expect(server.requests.filter((r) => r === 'GET /devices/me/bind-challenge')).toHaveLength(1)
      expect(server.boundDeviceId).toBe('test-device-id')
    })

    it('starts a fresh handshake after a shared one fails', async () => {
      const server = createFakeServer()
      localStorage.setItem(authTokenKey, 'retry-session-token')
      storedKeyPair = await generateFullKeyPair()
      const otherDevice = await generateFullKeyPair()
      // Sealed to another device: this attempt cannot open the nonce.
      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(otherDevice.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(otherDevice.mlkemPublicKey),
      })
      const client = clientFor(server)

      const results = await Promise.allSettled([ensureSessionBound(client), ensureSessionBound(client)])
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])

      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(storedKeyPair.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(storedKeyPair.mlkemPublicKey),
      })
      await ensureSessionBound(client)

      expect(server.requests.filter((r) => r === 'GET /devices/me/bind-challenge')).toHaveLength(2)
      expect(server.boundDeviceId).toBe('test-device-id')
    })

    it('fails rather than binding when the challenge was sealed to another device', async () => {
      const server = createFakeServer()
      // A distinct bearer, because `ensureSessionBound` dedupes per token: the
      // successful bind above already recorded the shared `test-token`, and in
      // production a new session always means a new token.
      localStorage.setItem(authTokenKey, 'another-session-token')
      storedKeyPair = await generateFullKeyPair()
      const otherDevice = await generateFullKeyPair()
      // Server seals to a DIFFERENT device's public key — the shape of a server
      // (or attacker) trying to bind a session it does not own.
      server.devicePublicKeys.set('test-device-id', {
        publicKey: await exportPublicKey(otherDevice.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(otherDevice.mlkemPublicKey),
      })

      await expect(ensureSessionBound(clientFor(server))).rejects.toThrow()

      expect(server.boundDeviceId).toBeNull()
    })
  })

  describe('registerThisDevice', () => {
    it('generates and stores a key pair when none exists', async () => {
      const server = createFakeServer()
      const result = await registerThisDevice(clientFor(server))
      expect(storedKeyPair).not.toBeNull()
      expect(result).toEqual({ trusted: false })
    })
  })

  describe('completeFirstDeviceSetup', () => {
    it('mints DEK 0, stores AK + keyring + primary, returns a 24-word key', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()

      const recoveryKey = await completeFirstDeviceSetup(clientFor(server))

      expect(recoveryKey.split(' ')).toHaveLength(24)
      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('0')).toBe(true)
      expect(storedPrimaryKeyId).toBe('0')
      // The first epoch is sealed and stored, so the epoch floor holds from setup on.
      expect(storedAKKeyVersion).toBe(1)
      expect(server.metadata?.schemeVersion).toBe(2)
      // The staged DEK 0 unwraps under the stored AK.
      const dek0 = await unwrapDEK(storedDEKs.get('0')!, storedAK!, '0')
      expect(dek0.algorithm.name).toBe('AES-GCM')
    })

    it('throws when the key pair is missing', async () => {
      const server = createFakeServer()
      await expect(completeFirstDeviceSetup(clientFor(server))).rejects.toThrow('Key pair not found')
    })

    it('marks the phrase as pending so a reload before confirmation is recoverable', async () => {
      // The returned phrase lives only in component state; the durable flag is
      // what lets the app re-prompt if the user never confirms saving it.
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      expect(isRecoveryPhrasePending()).toBe(false)

      await completeFirstDeviceSetup(clientFor(server))

      expect(isRecoveryPhrasePending()).toBe(true)
    })

    it('does not mark the phrase pending when setup fails', async () => {
      const server = createFakeServer()
      await expect(completeFirstDeviceSetup(clientFor(server))).rejects.toThrow()
      expect(isRecoveryPhrasePending()).toBe(false)
    })
  })

  describe('org escrow (THU-804 / THU-866)', () => {
    const env = import.meta.env as Record<string, unknown>
    let savedPin: unknown

    beforeEach(() => {
      savedPin = env.VITE_ORG_ESCROW_PUBLIC_KEY
    })

    afterEach(() => {
      if (savedPin === undefined) {
        delete env.VITE_ORG_ESCROW_PUBLIC_KEY
      } else {
        env.VITE_ORG_ESCROW_PUBLIC_KEY = savedPin
      }
    })

    /**
     * Pin a freshly minted hybrid operator escrow key into this build's env
     * (THU-866), returning the operator's private half to open what it escrows.
     */
    const pinOrgEscrowKey = async (): Promise<OrgEscrowPrivateKey> => {
      const { pin, privateKey } = await generateOrgEscrowKeys()
      env.VITE_ORG_ESCROW_PUBLIC_KEY = pin
      return privateKey
    }

    /** A build still pinning the pre-hybrid, P-256-only operator key. */
    const pinLegacyOrgEscrowKey = async (): Promise<void> => {
      const { publicKey } = await generateKeyPair()
      env.VITE_ORG_ESCROW_PUBLIC_KEY = await exportPublicKey(publicKey)
    }

    /** The operator opens the last envelope the server stored, as the test user. */
    const openStoredOrgEnvelope = async (server: FakeServer, privateKey: OrgEscrowPrivateKey): Promise<Uint8Array> => {
      const envelope = server.lastOrgEnvelope
      if (!envelope) {
        throw new Error('The server stored no org envelope')
      }
      expect(isOrgEnvelopeShape(envelope)).toBe(true)
      return openOrgEnvelope(envelope, privateKey, testUserId)
    }

    /**
     * A2 lying about escrow on the wire: enabled, with a key only the server
     * holds. The real route was deleted with THU-866, so this handler exists to
     * keep the assertion below non-vacuous — the fake server answers the old path
     * plausibly, and a pass means the client took its build-time pin and never
     * asked. If a client ever re-acquires that fetch, these tests fail.
     */
    const serveHostileOrgKey = async (server: FakeServer): Promise<void> => {
      const { publicKey } = await generateKeyPair()
      server.orgEscrow = { enabled: true, publicKey: await exportPublicKey(publicKey) }
    }

    /** The deleted route that used to drive the wrap target — no flow may request it. */
    const expectOrgKeyRouteUntouched = (server: FakeServer): void => {
      expect(server.requests).not.toContain('GET /encryption/org-key')
    }

    const makeAK = () => generateAK(true)

    it('buildOrgEnvelope escrows nothing when this build pins no key', async () => {
      delete env.VITE_ORG_ESCROW_PUBLIC_KEY
      expect(await buildOrgEnvelope(await makeAK(), 'test-user')).toBeUndefined()
    })

    it('buildOrgEnvelope wraps the AK to the pinned key as a hybrid 0x02 envelope', async () => {
      const privateKey = await pinOrgEscrowKey()
      const ak = await makeAK()
      const envelope = await buildOrgEnvelope(ak, testUserId)

      expect(isOrgEnvelopeShape(envelope ?? '')).toBe(true)
      expect(await openOrgEnvelope(envelope ?? '', privateKey, testUserId)).toEqual(
        new Uint8Array(await crypto.subtle.exportKey('raw', ak)),
      )
    })

    it('isPinnedOrgEscrowKeyUsable is false only for an unusable pin', async () => {
      delete env.VITE_ORG_ESCROW_PUBLIC_KEY
      expect(await isPinnedOrgEscrowKeyUsable()).toBe(true)
      await pinOrgEscrowKey()
      expect(await isPinnedOrgEscrowKeyUsable()).toBe(true)
      await pinLegacyOrgEscrowKey()
      expect(await isPinnedOrgEscrowKeyUsable()).toBe(false)
    })

    it('buildOrgEnvelope fails loudly on a P-256-only pin instead of escrowing weakly', async () => {
      await pinLegacyOrgEscrowKey()
      await expect(buildOrgEnvelope(await makeAK(), 'test-user')).rejects.toThrow(/P-256 only/)
    })

    it('completeFirstDeviceSetup sends nothing when the build pins a P-256-only key', async () => {
      const server = createFakeServer()
      await pinLegacyOrgEscrowKey()
      storedKeyPair = await generateFullKeyPair()

      await expect(completeFirstDeviceSetup(clientFor(server))).rejects.toThrow(/P-256 only/)

      expect(server.lastOrgEnvelope).toBeNull()
      expect(server.requests.some((request) => request.includes('/envelope'))).toBe(false)
      // Refused before the phrase is marked owed: no account, so no phrase.
      expect(isRecoveryPhrasePending()).toBe(false)
    })

    it('completeFirstDeviceSetup omits orgEnvelope when this build pins no key', async () => {
      const server = createFakeServer()
      await serveHostileOrgKey(server)
      delete env.VITE_ORG_ESCROW_PUBLIC_KEY
      storedKeyPair = await generateFullKeyPair()

      await completeFirstDeviceSetup(clientFor(server))

      // The escrow-DISABLED variant of THU-866: a deployment that configured no
      // escrow must not be talked into one by a server claiming escrow is on.
      expect(server.lastOrgEnvelope).toBeNull()
      expectOrgKeyRouteUntouched(server)
    })

    it('completeFirstDeviceSetup escrows to the pin while the server serves a hostile key', async () => {
      const server = createFakeServer()
      const privateKey = await pinOrgEscrowKey()
      await serveHostileOrgKey(server)
      storedKeyPair = await generateFullKeyPair()

      await completeFirstDeviceSetup(clientFor(server))

      expect(await openStoredOrgEnvelope(server, privateKey)).toHaveLength(32)
      expectOrgKeyRouteUntouched(server)
    })

    it('rotateAccountKey escrows to the pin while the server serves a hostile key', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const privateKey = await pinOrgEscrowKey()
      await serveHostileOrgKey(server)

      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      expect(await openStoredOrgEnvelope(server, privateKey)).toHaveLength(32)
      expectOrgKeyRouteUntouched(server)
    })

    it('migrateToV2 escrows to the pin while the server serves a hostile key', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV1Account(server, kp)
      const privateKey = await pinOrgEscrowKey()
      await serveHostileOrgKey(server)

      const result = await migrateToV2(clientFor(server))

      expect(result.outcome).toBe('migrated')
      expect(await openStoredOrgEnvelope(server, privateKey)).toHaveLength(32)
      expectOrgKeyRouteUntouched(server)
    })

    it('revokeDeviceAndRotate still revokes on a P-256-only pin, leaving the lockout to finish', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      await pinLegacyOrgEscrowKey()

      const error = await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      }).catch((err: unknown) => err)

      // A misconfigured build must never stop the emergency cut (THU-887): the
      // device is revoked, and only the rotation that follows fails, on the pin.
      expect(error).toBeInstanceOf(LockoutIncompleteError)
      expect(error).toMatchObject({ cause: expect.any(OrgEscrowKeyError) })
      expect(server.requests).toContain('POST /account/devices/other-device/revoke')
      expect(server.requests).not.toContain('POST /encryption/rotate')
    })
  })

  describe('approveDevice', () => {
    it('refuses a substituted own served envelope despite a valid recipient fingerprint and genuine witness', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const before = {
        ak: storedAK,
        keys: [...storedDEKs],
        primary: storedPrimaryKeyId,
        version: storedKeyVersion,
        anchor: storedKeyringAnchor,
      }
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, storedAK!, '0')
      expect(await keyringAnchorOpens(storedKeyringAnchor!, dek0)).toBe(true)
      server.envelopes.set(
        'test-device-id',
        await wrapAK(await generateAK(true), kp.ecdhPublicKey, kp.mlkemPublicKey, '0', 1),
      )
      const pending = await generateFullKeyPair()
      const ecdhPublicKey = await exportPublicKey(pending.ecdhPublicKey)
      const mlkemPublicKey = exportMlKemPublicKey(pending.mlkemPublicKey)
      const fingerprint = await createDeviceApprovalFingerprint({
        userId: testUserId,
        deviceId: 'pending-dev',
        ecdhPublicKey,
        mlkemPublicKey,
      })

      await expect(
        approveDevice(clientFor(server), 'pending-dev', ecdhPublicKey, mlkemPublicKey, {
          kind: 'fingerprint',
          fingerprint,
        }),
      ).rejects.toBeInstanceOf(AKAnchorError)
      expect(server.requests).not.toContain('POST /devices/pending-dev/envelope')
      expect(server.envelopes.has('pending-dev')).toBe(false)
      expect(storedAK).toBe(before.ak)
      expect([...storedDEKs]).toEqual(before.keys)
      expect(storedPrimaryKeyId).toBe(before.primary)
      expect(storedKeyVersion).toBe(before.version)
      expect(storedKeyringAnchor).toBe(before.anchor)
    })

    it('refuses a missing, wrong, or substituted-recipient fingerprint before any request', async () => {
      const server = createFakeServer()
      const pending = await generateFullKeyPair()
      const ecdhPublicKey = await exportPublicKey(pending.ecdhPublicKey)
      const mlkemPublicKey = exportMlKemPublicKey(pending.mlkemPublicKey)
      const correct = await createDeviceApprovalFingerprint({
        userId: testUserId,
        deviceId: 'pending-dev',
        ecdhPublicKey,
        mlkemPublicKey,
      })
      for (const fingerprint of ['', '0000-0000-0000-0000-0000-0000-0000-0000', correct.replace(/[0-9A-F]/, 'Z')]) {
        await expect(
          approveDevice(clientFor(server), 'pending-dev', ecdhPublicKey, mlkemPublicKey, {
            kind: 'fingerprint',
            fingerprint,
          }),
        ).rejects.toMatchObject({ reason: 'fingerprint-mismatch' })
      }
      const other = await generateFullKeyPair()
      await expect(
        approveDevice(clientFor(server), 'pending-dev', await exportPublicKey(other.ecdhPublicKey), mlkemPublicKey, {
          kind: 'fingerprint',
          fingerprint: correct,
        }),
      ).rejects.toThrow('fingerprint')
      expect(server.requests).toEqual([])
      expect(server.envelopes.size).toBe(0)
    })
    it('displays a fingerprint from authenticated identity and local transport keys only', async () => {
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      expect(await getThisDeviceApprovalFingerprint()).toBe(
        await createDeviceApprovalFingerprint({
          userId: 'test-user',
          deviceId: 'test-device-id',
          ecdhPublicKey: await exportPublicKey(kp.ecdhPublicKey),
          mlkemPublicKey: exportMlKemPublicKey(kp.mlkemPublicKey),
        }),
      )
    })
    it('rewraps the AK for the pending device and sends an approve proof', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const legacyCK = await generateDEK(true)
      await seedV2Account(server, kp, legacyCK)
      storedAK = await unwrapDeviceAK(server)
      // Stage DEK 0 locally so getCanarySecret can build the proof.
      storedDEKs.set('0', server.wrappedKeys.get('0')!)

      const pending = await generateFullKeyPair()
      await approveDevice(
        clientFor(server),
        'pending-dev',
        await exportPublicKey(pending.ecdhPublicKey),
        exportMlKemPublicKey(pending.mlkemPublicKey),
        {
          kind: 'fingerprint',
          fingerprint: await createDeviceApprovalFingerprint({
            userId: testUserId,
            deviceId: 'pending-dev',
            ecdhPublicKey: await exportPublicKey(pending.ecdhPublicKey),
            mlkemPublicKey: exportMlKemPublicKey(pending.mlkemPublicKey),
          }),
        },
      )

      // The pending device now has an envelope it can unwrap.
      expect(server.envelopes.has('pending-dev')).toBe(true)
      const opened = await unwrapAK(
        server.envelopes.get('pending-dev')!,
        pending.ecdhPrivateKey,
        pending.mlkemSecretKey,
      )
      expect(await unwrapDEK(server.wrappedKeys.get('0')!, opened.ak, '0')).toBeInstanceOf(CryptoKey)
      const other = await generateFullKeyPair()
      await expect(
        unwrapAK(server.envelopes.get('pending-dev')!, other.ecdhPrivateKey, other.mlkemSecretKey),
      ).rejects.toThrow()
    })
  })

  describe('approveDevice with an approval code', () => {
    /** The trusted device's view of an honest attempt: the new device's commitment, our challenge, its reveal. */
    const codeConfirmationFor = async (ecdhPublicKey: string, mlkemPublicKey: string) => {
      const sessionId = createApprovalSessionId()
      const challenge = createApprovalNonce()
      const reveal = createApprovalNonce()
      const context = await createApprovalCodeContext(
        { userId: testUserId, deviceId: 'pending-dev', ecdhPublicKey, mlkemPublicKey },
        sessionId,
      )
      return {
        kind: 'code' as const,
        sessionId,
        challenge,
        reveal,
        commitment: await createApprovalCommitment(context, reveal),
        code: await deriveApprovalCode(context, 'test-device-id', challenge, reveal),
      }
    }

    it('rewraps the AK for the pending device when the code matches', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      storedAK = await unwrapDeviceAK(server)
      storedDEKs.set('0', server.wrappedKeys.get('0')!)
      const pending = await generateFullKeyPair()
      const ecdhPublicKey = await exportPublicKey(pending.ecdhPublicKey)
      const mlkemPublicKey = exportMlKemPublicKey(pending.mlkemPublicKey)

      await approveDevice(
        clientFor(server),
        'pending-dev',
        ecdhPublicKey,
        mlkemPublicKey,
        await codeConfirmationFor(ecdhPublicKey, mlkemPublicKey),
      )

      const opened = await unwrapAK(
        server.envelopes.get('pending-dev')!,
        pending.ecdhPrivateKey,
        pending.mlkemSecretKey,
      )
      expect(await unwrapDEK(server.wrappedKeys.get('0')!, opened.ak, '0')).toBeInstanceOf(CryptoKey)
    })

    it('refuses a wrong code, a forged commitment, or substituted keys before any request', async () => {
      const server = createFakeServer()
      const pending = await generateFullKeyPair()
      const ecdhPublicKey = await exportPublicKey(pending.ecdhPublicKey)
      const mlkemPublicKey = exportMlKemPublicKey(pending.mlkemPublicKey)
      const honest = await codeConfirmationFor(ecdhPublicKey, mlkemPublicKey)
      const substitutedEcdh = await exportPublicKey((await generateFullKeyPair()).ecdhPublicKey)
      const attempts = [
        { ecdh: ecdhPublicKey, confirmation: { ...honest, code: honest.code === '01' ? '02' : '01' } },
        { ecdh: ecdhPublicKey, confirmation: { ...honest, commitment: 'f'.repeat(64) } },
        { ecdh: substitutedEcdh, confirmation: honest },
      ]
      for (const attempt of attempts) {
        await expect(
          approveDevice(clientFor(server), 'pending-dev', attempt.ecdh, mlkemPublicKey, attempt.confirmation),
        ).rejects.toMatchObject({ reason: 'code-mismatch' })
      }
      expect(server.requests).toEqual([])
    })
  })

  describe('checkApprovalAndUnwrap', () => {
    it('rejects missing, malformed, wrong-account, wrong-device, and changed-key attestations without staging', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak = await seedV2Account(server, kp, await generateDEK(true))
      const canary = await unwrapCanaryKey(ak, testUserId, server.metadata!.canaryIv!, server.metadata!.canaryCtext!)
      const anchor = {
        userId: testUserId,
        deviceId: 'test-device-id',
        ecdhPublicKey: await exportPublicKey(kp.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(kp.mlkemPublicKey),
      }
      const other = await generateFullKeyPair()
      const invalid = [
        null,
        'malformed',
        await signDeviceAttestation(canary, { ...anchor, userId: 'other-user' }),
        await signDeviceAttestation(canary, { ...anchor, deviceId: 'other-device' }),
        await signDeviceAttestation(canary, { ...anchor, ecdhPublicKey: await exportPublicKey(other.ecdhPublicKey) }),
        await signDeviceAttestation(canary, { ...anchor, mlkemPublicKey: exportMlKemPublicKey(other.mlkemPublicKey) }),
        await signDeviceAttestation((await mintCanary(await generateAK(true), testUserId)).canaryKey, anchor),
      ]
      for (const attestation of invalid) {
        if (attestation) {
          seededDeviceAttestations.set(anchor.deviceId, attestation)
        } else {
          seededDeviceAttestations.delete(anchor.deviceId)
        }
        await expect(checkApprovalAndUnwrap(clientFor(server))).rejects.toMatchObject({
          reason: 'recipient-unverified',
        })
        expect(storedAK).toBeNull()
        expect(storedDEKs.size).toBe(0)
        expect(storedPrimaryKeyId).toBeNull()
        expect(storedKeyVersion).toBeNull()
        expect(storedKeyringAnchor).toBeNull()
      }
    })
    it('classifies a candidate-canary open failure as receiver verification failure without staging', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await seedV2Account(server, storedKeyPair, await generateDEK(true))
      server.metadata!.canaryCtext = 'AAAA'
      await expect(checkApprovalAndUnwrap(clientFor(server))).rejects.toMatchObject({ reason: 'recipient-unverified' })
      expect(storedAK).toBeNull()
      expect(storedDEKs.size).toBe(0)
      expect(storedPrimaryKeyId).toBeNull()
      expect(storedKeyringAnchor).toBeNull()
    })

    it('unwraps + stores the AK and stages the keyring when approved', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))

      const result = await checkApprovalAndUnwrap(clientFor(server))

      expect(result).toBe(true)
      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('0')).toBe(true)
      expect(storedDEKs.has('v1')).toBe(true)
    })

    it('returns false when the envelope is not yet present (404)', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      const result = await checkApprovalAndUnwrap(clientFor(server))
      expect(result).toBe(false)
    })
  })

  describe('stageKeyring', () => {
    /**
     * Rotate the account elsewhere: re-wrap the server keyring under a brand-new
     * AK, replace this device's envelope with one carrying it, and bump the
     * version — exactly the state another device's rotation leaves behind.
     */
    const rotateOnServer = async (server: FakeServer, kp: StoredKeyPair): Promise<CryptoKey> => {
      const { ak: oldAK } = await unwrapAK(
        server.envelopes.get('test-device-id')!,
        kp.ecdhPrivateKey,
        kp.mlkemSecretKey,
      )
      const newAK = await generateAK(true)
      for (const [keyId, wrapped] of [...server.wrappedKeys]) {
        server.wrappedKeys.set(keyId, await wrapDEK(await unwrapDEK(wrapped, oldAK, keyId, true), newAK, keyId))
      }
      server.envelopes.set(
        'test-device-id',
        await wrapAK(
          newAK,
          kp.ecdhPublicKey,
          kp.mlkemPublicKey,
          server.metadata!.primaryKeyId,
          server.metadata!.keyVersion + 1,
        ),
      )
      server.metadata!.keyVersion += 1
      return newAK
    }

    it('refuses an empty served keyring instead of pruning every staged DEK', async () => {
      // Withholding the keyring is a documented DoS; DELETING the local copies
      // on the strength of one response is not. The staged blobs are also what
      // a poisoned keyring is repaired from (THU-871), so this is the one
      // "served nothing" case that must not be treated as "nothing to keep".
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      expect(storedDEKs.size).toBeGreaterThan(0)

      const before = new Map(storedDEKs)
      server.wrappedKeys.clear()
      await stageKeyring(clientFor(server))

      expect([...storedDEKs]).toEqual([...before])
    })

    it('adopts the rotated AK instead of staging a keyring the stored AK cannot open', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      await rotateOnServer(server, kp)
      await stageKeyring(clientFor(server))

      // The invariant: whatever landed in IndexedDB opens under the stored AK.
      // Pre-fix this staged new-AK wrappings next to the old AK, and every
      // decode failed open to raw ciphertext until an unwrap-failed escalation.
      for (const keyId of ['0', 'v1']) {
        expect(await unwrapDEK(storedDEKs.get(keyId)!, storedAK!, keyId).then(() => true)).toBe(true)
      }
      expect(storedKeyVersion).toBe(2)
    })

    it('mirrors the served keyring, dropping a staged DEK the server no longer lists', async () => {
      // THU-871's prune step. `stageWrappedDEKs` only ever puts, so without it a
      // key_id that left the server keyring keeps a stale blob here forever and
      // resolves to a permanent `unwrap-failed` on every read that names it.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      storedDEKs.set('99', 'stale-wrapped-blob-no-longer-served')
      await stageKeyring(clientFor(server))

      expect(storedDEKs.has('99')).toBe(false)
      // The served ids survive — a prune that emptied the store would also
      // satisfy the assertion above.
      expect([...storedDEKs.keys()].sort()).toEqual(['0', 'v1'])
    })

    it('ignores a steered metadata primary key_id but still stages the keys (THU-876/THU-890)', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      expect(storedPrimaryKeyId).toBe('0')

      // A2 points the metadata primary at the decrypt-only legacy slot. Every
      // DEK it serves is honest and opens under our AK — only the pointer is a
      // lie. Post-THU-890 the served pointer is ADVISORY: the fast path never
      // stores a pointer at all (only an adopted envelope's sealed pointer is
      // trusted), so the steer — and equally a grammar-valid rollback like
      // `'0'` after a rotation — simply never reaches durable state.
      server.metadata!.primaryKeyId = 'v1'
      server.metadata!.keyVersion += 1
      storedDEKs.clear()

      await stageKeyring(clientFor(server))

      // The steer is ignored and the primary already in force survives...
      expect(storedPrimaryKeyId).toBe('0')
      // ...while the keys and the version still land: the DEKs are
      // self-verifying, the pointer is not, and ignoring it must not cost the
      // device its reads.
      expect([...storedDEKs.keys()].sort()).toEqual(['0', 'v1'])
      expect(storedKeyVersion).toBe(server.metadata!.keyVersion)
    })

    it('a grammar-valid pointer rollback in metadata never reaches durable state (THU-890)', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const seededAK = await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      // A DEK mint moved the primary to '1' elsewhere; this device adopts the
      // envelope that seals the new pointer (same AK — a pure mint, no AK
      // rotation, keeps the witness and the staged keyring valid).
      server.metadata!.primaryKeyId = '1'
      server.wrappedKeys.set('1', (await mintDEK(seededAK, '1')).wrappedKey)
      server.envelopes.set('test-device-id', await wrapAK(seededAK, kp.ecdhPublicKey, kp.mlkemPublicKey, '1', 1))
      await refreshAK(clientFor(server))
      expect(storedPrimaryKeyId).toBe('1')

      // THE ROLLBACK (THU-890): A2 serves the old pointer '0' while the keyring
      // still opens under the current AK — the exact move that used to steer
      // new writes back onto the DEK a revoked device copied.
      server.metadata!.primaryKeyId = '0'
      server.metadata!.keyVersion += 1

      await stageKeyring(clientFor(server))

      // The fast path staged keys + version but the pointer never moved: it has
      // no trusted source outside an adopted envelope, and no adoption happened.
      expect(storedPrimaryKeyId).toBe('1')
      expect(storedKeyVersion).toBe(server.metadata!.keyVersion)
    })

    it('does not re-fetch the envelope when the stored AK still opens the keyring', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      server.requests.length = 0
      await stageKeyring(clientFor(server))

      expect(server.requests).not.toContain('GET /devices/me/envelope')
    })
  })

  /**
   * THU-869 — the AK envelope is ANONYMOUS: `wrapAK` needs only this device's
   * PUBLIC ECDH + ML-KEM keys, which the server stores. So a malicious server
   * mints an AK of its own, wraps it to those keys, and the device unwraps it
   * with its own private keys and cannot tell the sender changed. The defence is
   * a device-local witness to DEK "0"'s key material: DEK "0" is minted once per
   * account and every rotation re-wraps the SAME key, so a candidate AK that
   * cannot reproduce it is not this account's AK.
   */
  describe('inbound AK adoption (THU-869)', () => {
    /** A2 mints its own AK + DEK "0" and serves both, as a matching pair. */
    const substituteAKOnServer = async (server: FakeServer, kp: StoredKeyPair): Promise<CryptoKey> => {
      const attackerAK = await generateAK(true)
      for (const [keyId, wrapped] of [...server.wrappedKeys]) {
        void wrapped
        server.wrappedKeys.set(keyId, await wrapDEK(await generateDEK(true), attackerAK, keyId))
      }
      // A newer epoch, so the witness rather than the epoch floor is what refuses it.
      server.envelopes.set(
        'test-device-id',
        await wrapAK(attackerAK, kp.ecdhPublicKey, kp.mlkemPublicKey, '0', server.metadata!.keyVersion + 1),
      )
      server.metadata!.keyVersion += 1
      return attackerAK
    }

    const establishedDevice = async (): Promise<{ server: FakeServer; kp: StoredKeyPair }> => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      return { server, kp }
    }

    it('mints a witness for an established device, from local state', async () => {
      await establishedDevice()

      expect(storedKeyringAnchor).not.toBeNull()
      expect(storedKeyringAnchor!.version).toBe(anchorVersion)
      // Bound to DEK "0"'s material, so it opens under the DEK "0" the local AK
      // yields — and under nothing else.
      const dek0 = await unwrapDEK(storedDEKs.get(initialKeyId)!, storedAK!, initialKeyId)
      expect(await keyringAnchorOpens(storedKeyringAnchor!, dek0)).toBe(true)
    })

    it('refuses a substituted AK and keeps the keys already in force', async () => {
      const { server, kp } = await establishedDevice()
      const honestAK = storedAK
      const honestDEKs = new Map(storedDEKs)
      const honestVersion = storedKeyVersion

      const attackerAK = await substituteAKOnServer(server, kp)

      const errors: string[] = []
      const consoleError = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(' '))
      })
      try {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
      } finally {
        consoleError.mockRestore()
      }

      // Nothing was written: not the AK, not the keyring, not the version.
      expect(storedAK).toBe(honestAK)
      expect(storedAK).not.toBe(attackerAK)
      expect([...storedDEKs]).toEqual([...honestDEKs])
      expect(storedKeyVersion).toBe(honestVersion)
      expect(errors.some((line) => line.includes('refused an inbound account key (material-mismatch)'))).toBe(true)
    })

    it('still adopts a LEGITIMATELY rotated AK — the no-wedge property', async () => {
      const { server, kp } = await establishedDevice()
      const anchorBefore = storedKeyringAnchor

      // A real rotation elsewhere: the SAME DEKs re-wrapped under a new AK.
      const { ak: oldAK } = await unwrapAK(
        server.envelopes.get('test-device-id')!,
        kp.ecdhPrivateKey,
        kp.mlkemSecretKey,
      )
      const newAK = await generateAK(true)
      for (const [keyId, wrapped] of [...server.wrappedKeys]) {
        server.wrappedKeys.set(keyId, await wrapDEK(await unwrapDEK(wrapped, oldAK, keyId, true), newAK, keyId))
      }
      server.envelopes.set(
        'test-device-id',
        await wrapAK(
          newAK,
          kp.ecdhPublicKey,
          kp.mlkemPublicKey,
          server.metadata!.primaryKeyId,
          server.metadata!.keyVersion + 1,
        ),
      )
      server.metadata!.keyVersion += 1

      await refreshAK(clientFor(server))

      // Adopted, keyring staged, and the witness untouched — a rotation changes
      // the wrapping, never DEK "0"'s material, which is why this passes.
      expect(await unwrapDEK(storedDEKs.get(initialKeyId)!, storedAK!, initialKeyId).then(() => true)).toBe(true)
      expect(storedKeyVersion).toBe(server.metadata!.keyVersion)
      expect(storedKeyringAnchor).toBe(anchorBefore)
    })

    it('refuses when the server withholds key_id "0" from an established device', async () => {
      // The bypass that made the first draft of this fix a no-op: the check
      // skips when there is no witness, so a server that never serves DEK "0"
      // means no device ever mints one. Refusing turns that starvation from a
      // silent bypass into a denial of service.
      const { server, kp } = await establishedDevice()
      storedKeyringAnchor = null
      storedDEKs.delete(initialKeyId)
      await substituteAKOnServer(server, kp)
      server.wrappedKeys.delete(initialKeyId)

      const consoleError = spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(/no-witness/)
      } finally {
        consoleError.mockRestore()
      }
    })

    it('does not rewrite a current witness when the served DEK "0" is relabelled', async () => {
      // A served DEK "0" whose MATERIAL is not the witnessed one (the wrap AAD
      // now blocks a byte-copy relabel of another row, THU-893, but an in-origin
      // writer or a correctly-labelled substitute blob remains conceivable). A
      // "re-mint whenever the witness disagrees with local state" rule would
      // quietly repoint the witness at a key the server chose. Write-once is
      // what makes that impossible.
      const { server, kp } = await establishedDevice()
      const anchorBefore = storedKeyringAnchor
      expect(anchorBefore).not.toBeNull()

      const { ak } = await unwrapAK(server.envelopes.get('test-device-id')!, kp.ecdhPrivateKey, kp.mlkemSecretKey)
      server.wrappedKeys.set(initialKeyId, await wrapDEK(await generateDEK(true), ak, initialKeyId))
      server.metadata!.keyVersion += 1

      await stageKeyring(clientFor(server)).catch(() => undefined)

      expect(storedKeyringAnchor).toBe(anchorBefore)
    })

    it('re-mints only when the stored witness format is superseded', async () => {
      const { server } = await establishedDevice()
      const dek0 = await unwrapDEK(storedDEKs.get(initialKeyId)!, storedAK!, initialKeyId)
      // A device carrying the previous on-disk format. It must re-mint from
      // local state rather than read as a substituted key, or an `anchorVersion`
      // bump would brick every device on every account.
      storedKeyringAnchor = { ...(await mintKeyringAnchor(dek0)), version: anchorVersion - 1 }

      await stageKeyring(clientFor(server))

      expect(storedKeyringAnchor!.version).toBe(anchorVersion)
      expect(await keyringAnchorOpens(storedKeyringAnchor!, dek0)).toBe(true)
    })

    it('leaves a brand-new device unverified — first adoption is trust-on-first-use', async () => {
      // A device with no AK and no witness shares no secret with the account and
      // its only channel is the adversary, so its FIRST key cannot be checked.
      // Pinned deliberately so the skip is never mistaken for an oversight.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      expect(storedAK).toBeNull()
      expect(storedKeyringAnchor).toBeNull()

      expect(await checkApprovalAndUnwrap(clientFor(server))).toBe(true)
      expect(storedAK).not.toBeNull()
      expect(storedKeyringAnchor).not.toBeNull()
    })

    it('reports a device that is not approved yet rather than treating it as tampering', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      server.envelopes.delete('test-device-id')

      expect(await checkApprovalAndUnwrap(clientFor(server))).toBe(false)
    })
  })

  /**
   * Epoch replay. DEK "0" is the same in every epoch, so an older envelope served
   * with its own keyring passes the witness. Without a sealed epoch, a server
   * could hand a device the epoch before a revocation and put new writes back
   * under a DEK the revoked device still holds.
   */
  describe('epoch replay', () => {
    type ServedEpoch = { envelope: string; wrappedKeys: Map<KeyId, string>; metadata: MetaState }

    const captureEpoch = (server: FakeServer): ServedEpoch => ({
      envelope: server.envelopes.get('test-device-id')!,
      wrappedKeys: new Map(server.wrappedKeys),
      metadata: { ...server.metadata! },
    })

    const replayEpoch = (server: FakeServer, epoch: ServedEpoch, metadata: Partial<MetaState> = {}): void => {
      server.envelopes.set('test-device-id', epoch.envelope)
      server.wrappedKeys = new Map(epoch.wrappedKeys)
      server.metadata = { ...epoch.metadata, ...metadata }
    }

    /** Establish this device at epoch 1, then revoke another device: epoch 2, primary "1". */
    const revokedAccount = async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const seededAK = await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const beforeRevocation = captureEpoch(server)
      await revokeDeviceAndRotate(clientFor(server), 'revoked-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })
      expect(storedPrimaryKeyId).toBe('1')
      expect(storedKeyVersion).toBe(2)
      const current = { ak: storedAK, keys: [...storedDEKs], primary: storedPrimaryKeyId, version: storedKeyVersion }
      return { server, kp, seededAK, beforeRevocation, current }
    }

    const expectStateKept = (current: Awaited<ReturnType<typeof revokedAccount>>['current']): void => {
      expect(storedAK).toBe(current.ak)
      expect([...storedDEKs]).toEqual(current.keys)
      expect(storedPrimaryKeyId).toBe(current.primary)
      expect(storedKeyVersion).toBe(current.version)
    }

    // A function, so TypeScript does not narrow the module-level pointer to null afterwards.
    const losePointer = (): void => {
      storedPrimaryKeyId = null
    }

    const silenceErrors = async (run: () => Promise<void>): Promise<string[]> => {
      const errors: string[] = []
      const consoleError = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(' '))
      })
      try {
        await run()
      } finally {
        consoleError.mockRestore()
      }
      return errors
    }

    it('seals the next local epoch into every envelope a rotation writes', async () => {
      const { server, kp } = await revokedAccount()

      const own = await unwrapAK(server.envelopes.get('test-device-id')!, kp.ecdhPrivateKey, kp.mlkemSecretKey)
      const recovery = await unwrapAK(
        server.metadata!.recoveryWrappedAk!,
        fixtureRecoveryKeyPair.ecdhPrivateKey,
        fixtureRecoveryKeyPair.mlkemSecretKey,
      )
      expect(own).toMatchObject({ keyVersion: 2, primaryKeyId: '1' })
      expect(recovery).toMatchObject({ keyVersion: 2, primaryKeyId: '1' })
      expect(storedAKKeyVersion).toBe(2)
    })

    it('refuses a complete replay of the epoch before a revocation and keeps the new primary', async () => {
      const { server, beforeRevocation, current } = await revokedAccount()
      replayEpoch(server, beforeRevocation)

      const errors = await silenceErrors(async () => {
        await expect(stageKeyring(clientFor(server))).rejects.toThrow(AKAnchorError)
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
      })

      expectStateKept(current)
      expect(errors.some((line) => line.includes('refused an inbound account key (stale-epoch)'))).toBe(true)
    })

    it('refuses an old envelope served with a forged newer key_version', async () => {
      const { server, beforeRevocation, current } = await revokedAccount()
      // The responder calls refreshAK when the served key_version rises.
      replayEpoch(server, beforeRevocation, { keyVersion: 3 })

      await silenceErrors(async () => {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
        await expect(ensureV2Encryption(clientFor(server))).rejects.toThrow(AKAnchorError)
      })

      expectStateKept(current)
    })

    it('refuses an unversioned envelope once the device holds a versioned AK', async () => {
      const { server, kp, seededAK, beforeRevocation, current } = await revokedAccount()
      const envelope = await wrapUnversionedAK(seededAK, kp.ecdhPublicKey, kp.mlkemPublicKey, '0')
      replayEpoch(server, { ...beforeRevocation, envelope }, { keyVersion: 3 })

      await silenceErrors(async () => {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
      })

      expectStateKept(current)
    })

    it('does not let an approver rewrap a replayed older envelope for a new device', async () => {
      const { server, beforeRevocation } = await revokedAccount()
      replayEpoch(server, beforeRevocation)
      const pending = await generateFullKeyPair()
      const ecdhPublicKey = await exportPublicKey(pending.ecdhPublicKey)
      const mlkemPublicKey = exportMlKemPublicKey(pending.mlkemPublicKey)
      const fingerprint = await createDeviceApprovalFingerprint({
        userId: testUserId,
        deviceId: 'pending-dev',
        ecdhPublicKey,
        mlkemPublicKey,
      })

      await expect(
        approveDevice(clientFor(server), 'pending-dev', ecdhPublicKey, mlkemPublicKey, {
          kind: 'fingerprint',
          fingerprint,
        }),
      ).rejects.toThrow(AKAnchorError)
      expect(server.envelopes.has('pending-dev')).toBe(false)
    })

    it('refuses a replayed older recovery slot on a device that holds a newer AK', async () => {
      const { server, beforeRevocation, current } = await revokedAccount()
      replayEpoch(server, beforeRevocation)

      await expect(recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))).rejects.toThrow(
        AKAnchorError,
      )

      expectStateKept(current)
      expect(server.requests).not.toContain('POST /devices')
    })

    it('still adopts a newer epoch and re-adopts the current one to restore a lost pointer', async () => {
      const { server, kp, current } = await revokedAccount()
      const currentAK = storedAK!
      // A rotation elsewhere: same DEKs under a new AK, sealed for epoch 3.
      const newAK = await generateAK(true)
      for (const [keyId, wrapped] of [...server.wrappedKeys]) {
        server.wrappedKeys.set(keyId, await wrapDEK(await unwrapDEK(wrapped, currentAK, keyId, true), newAK, keyId))
      }
      server.envelopes.set('test-device-id', await wrapAK(newAK, kp.ecdhPublicKey, kp.mlkemPublicKey, '1', 3))
      server.metadata!.keyVersion = 3

      await refreshAK(clientFor(server))
      expect(storedAKKeyVersion).toBe(3)
      expect(storedKeyVersion).toBe(3)
      expect(await unwrapDEK(storedDEKs.get('1')!, storedAK!, '1').then(() => true)).toBe(true)

      // Same epoch, same AK: a device that lost its pointer re-adopts it.
      losePointer()
      await stageKeyring(clientFor(server))
      expect(storedPrimaryKeyId).toBe(current.primary)
    })

    it('keeps adopting unversioned rotations until the first versioned one, then refuses unversioned', async () => {
      // An installation from before the epoch was sealed: its AK came from a 0x02
      // envelope, so it has no floor and behaves as it always did.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak1 = await seedV2Account(server, kp, await generateDEK(true))
      server.envelopes.set('test-device-id', await wrapUnversionedAK(ak1, kp.ecdhPublicKey, kp.mlkemPublicKey, '0'))
      await checkApprovalAndUnwrap(clientFor(server))
      expect(storedAKKeyVersion).toBe(0)

      const rotate = async (from: CryptoKey, envelopeFor: (ak: CryptoKey) => Promise<string>) => {
        const to = await generateAK(true)
        for (const [keyId, wrapped] of [...server.wrappedKeys]) {
          server.wrappedKeys.set(keyId, await wrapDEK(await unwrapDEK(wrapped, from, keyId, true), to, keyId))
        }
        server.envelopes.set('test-device-id', await envelopeFor(to))
        server.metadata!.keyVersion += 1
        return to
      }

      const ak2 = await rotate(ak1, (ak) => wrapUnversionedAK(ak, kp.ecdhPublicKey, kp.mlkemPublicKey, '0'))
      const beforeVersioned = captureEpoch(server)
      await refreshAK(clientFor(server))
      expect(storedAKKeyVersion).toBe(0)
      expect(storedKeyVersion).toBe(2)

      await rotate(ak2, (ak) => wrapAK(ak, kp.ecdhPublicKey, kp.mlkemPublicKey, '0', 3))
      await refreshAK(clientFor(server))
      expect(storedAKKeyVersion).toBe(3)
      const current = { ak: storedAK, keys: [...storedDEKs], primary: storedPrimaryKeyId, version: storedKeyVersion }

      replayEpoch(server, beforeVersioned, { keyVersion: 4 })
      await silenceErrors(async () => {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
      })
      expectStateKept(current)
    })

    it('refuses an installation-era replay across a revocation, before any versioned envelope', async () => {
      // A device installed before the epoch was sealed: every envelope is 0x02,
      // so there is no epoch floor. The sealed primary pointer still acts as a floor.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak1 = await seedV2Account(server, kp, await generateDEK(true))
      server.envelopes.set('test-device-id', await wrapUnversionedAK(ak1, kp.ecdhPublicKey, kp.mlkemPublicKey, '0'))
      await checkApprovalAndUnwrap(clientFor(server))
      const beforeRevocation = captureEpoch(server)

      // An older client revokes another device: new AK, primary "1", still 0x02.
      const ak2 = await generateAK(true)
      for (const [keyId, wrapped] of [...server.wrappedKeys]) {
        server.wrappedKeys.set(keyId, await wrapDEK(await unwrapDEK(wrapped, ak1, keyId, true), ak2, keyId))
      }
      server.wrappedKeys.set('1', (await mintDEK(ak2, '1')).wrappedKey)
      server.envelopes.set('test-device-id', await wrapUnversionedAK(ak2, kp.ecdhPublicKey, kp.mlkemPublicKey, '1'))
      server.metadata = { ...server.metadata!, keyVersion: 2, primaryKeyId: '1' }
      await refreshAK(clientFor(server))
      expect(storedPrimaryKeyId).toBe('1')
      expect(storedAKKeyVersion).toBe(0)
      const current = { ak: storedAK, keys: [...storedDEKs], primary: storedPrimaryKeyId, version: storedKeyVersion }

      replayEpoch(server, beforeRevocation, { keyVersion: 3 })
      await silenceErrors(async () => {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
        await expect(stageKeyring(clientFor(server))).rejects.toThrow(AKAnchorError)
      })
      expectStateKept(current)
    })

    it('refuses an authentic fork at the same epoch that keeps the retired primary', async () => {
      // Another device, kept on the pre-revocation epoch by the server, rotates
      // its AK without minting: an authentic epoch-2 envelope with primary "0".
      const { server, kp, seededAK, beforeRevocation, current } = await revokedAccount()
      const forkAK = await generateAK(true)
      replayEpoch(server, {
        envelope: await wrapAK(forkAK, kp.ecdhPublicKey, kp.mlkemPublicKey, '0', 2),
        wrappedKeys: new Map(
          await Promise.all(
            [...beforeRevocation.wrappedKeys].map(
              async ([keyId, wrapped]) =>
                [keyId, await wrapDEK(await unwrapDEK(wrapped, seededAK, keyId, true), forkAK, keyId)] as const,
            ),
          ),
        ),
        metadata: { ...beforeRevocation.metadata, keyVersion: 2 },
      })

      await silenceErrors(async () => {
        await expect(refreshAK(clientFor(server))).rejects.toThrow(AKAnchorError)
      })
      expectStateKept(current)
    })

    it('seals the next epoch from local state, so inflated metadata cannot exhaust it', async () => {
      const { server, kp } = await revokedAccount()
      const trusted = async () => [await deviceKeysFor(kp, 'test-device-id')]
      // The served key_version reaches local polling state through the fast path.
      server.metadata!.keyVersion = 2 ** 32 - 2
      await stageKeyring(clientFor(server))
      expect(storedKeyVersion).toBe(2 ** 32 - 2)

      await rotateAccountKey(clientFor(server), { listTrustedDevices: trusted })
      const sealed = await unwrapAK(server.envelopes.get('test-device-id')!, kp.ecdhPrivateKey, kp.mlkemSecretKey)
      expect(sealed.keyVersion).toBe(3)
      expect(storedAKKeyVersion).toBe(3)

      // Honest again: the next rotation still fits.
      server.metadata!.keyVersion = 4
      await rotateAccountKey(clientFor(server), { listTrustedDevices: trusted })
      expect(storedAKKeyVersion).toBe(4)
    })

    it('refuses an older versioned epoch that sealed the same primary', async () => {
      // An AK-only rotation (a phrase change, a passkey enrollment) keeps the
      // primary, so only the epoch floor tells the two epochs apart.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const before = captureEpoch(server)
      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })
      expect(storedPrimaryKeyId).toBe('0')
      expect(storedAKKeyVersion).toBe(2)
      const current = { ak: storedAK, keys: [...storedDEKs], primary: storedPrimaryKeyId, version: storedKeyVersion }

      replayEpoch(server, before)
      await silenceErrors(async () => {
        await expect(stageKeyring(clientFor(server))).rejects.toThrow(AKAnchorError)
      })
      expectStateKept(current)
    })

    const encodedKeyId = async (): Promise<string | undefined> =>
      parseWireValue(await codec.encode('a note', { table: 'tasks', column: 'item', rowId: 'row-1' }))?.keyId

    it('a warmed encoder stops using the retired primary when recovery adopts a newer epoch', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      // A sibling's local state, left on epoch 1 while the account moves on.
      const sibling = {
        ak: storedAK,
        deks: new Map(storedDEKs),
        primary: storedPrimaryKeyId,
        akVersion: storedAKKeyVersion,
        version: storedKeyVersion,
      }
      await revokeDeviceAndRotate(clientFor(server), 'revoked-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })
      storedAK = sibling.ak
      storedDEKs.clear()
      sibling.deks.forEach((wrapped, keyId) => storedDEKs.set(keyId, wrapped))
      storedPrimaryKeyId = sibling.primary
      storedAKKeyVersion = sibling.akVersion
      storedKeyVersion = sibling.version
      resetCodecState()
      expect(await encodedKeyId()).toBe('0')

      await recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))

      expect(storedAKKeyVersion).toBe(2)
      expect(await encodedKeyId()).toBe('1')
    })

    it('a warmed encoder fails closed rather than using the retired primary when staging fails', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      resetCodecState()
      expect(await encodedKeyId()).toBe('0')

      failStageDEKs = true
      const consoleError = spyOn(console, 'error').mockImplementation(() => {})
      try {
        await revokeDeviceAndRotate(clientFor(server), 'revoked-device', {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        })
      } finally {
        consoleError.mockRestore()
      }
      await expect(encodedKeyId()).rejects.toThrow('Encryption keys unavailable')

      failStageDEKs = false
      await stageKeyring(clientFor(server))
      expect(await encodedKeyId()).toBe('1')
    })

    it('keeps the AK, epoch and new primary together when staging fails after a revocation commits', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      failStageDEKs = true
      const consoleError = spyOn(console, 'error').mockImplementation(() => {})
      try {
        await revokeDeviceAndRotate(clientFor(server), 'revoked-device', {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        })
      } finally {
        consoleError.mockRestore()
      }
      failStageDEKs = false

      // The staging never landed, but the new AK never sits next to the old pointer.
      expect(storedPrimaryKeyId).toBe('1')
      expect(storedAKKeyVersion).toBe(2)
      expect(storedKeyVersion).toBe(1)

      // A server lowering key_version cannot make the fast path keep "0".
      server.metadata!.keyVersion = 1
      await ensureV2Encryption(clientFor(server))
      await stageKeyring(clientFor(server))
      expect(storedPrimaryKeyId).toBe('1')
      expect(await unwrapDEK(storedDEKs.get('1')!, storedAK!, '1').then(() => true)).toBe(true)
    })
  })

  describe('recoverWithKey — v1 phrase on an account still on scheme 1', () => {
    /** A v1 account whose only CK holder is gone; this device is fresh and pending. */
    const lostV1Account = async () => {
      // Recovery binds the session, and the binding is remembered per token, so
      // use one no other test expects to find unbound.
      localStorage.setItem(authTokenKey, `v1-recovery-${crypto.randomUUID()}`)
      const server = createFakeServer()
      const { legacyCK } = await seedV1Account(server, await generateFullKeyPair())
      server.envelopes.delete('test-device-id')
      server.deviceTrusted.set('test-device-id', false)
      const v1Phrase = encodeRecoverySeed(new Uint8Array(await crypto.subtle.exportKey('raw', legacyCK)))
      return { server, legacyCK, v1Phrase }
    }

    it('checks the phrase locally and asks for a step-up code before any write', async () => {
      const { server, v1Phrase } = await lostV1Account()

      expect(await recoverWithKey(clientFor(server), v1Phrase)).toEqual({ outcome: 'step-up-required' })

      expect(server.requests).toEqual(['GET /encryption/canary'])
      expect(storedKeyPair).toBeNull()
    })

    it('migrates the account from this device with the code, and legacy data still decrypts', async () => {
      const { server, legacyCK, v1Phrase } = await lostV1Account()
      const legacyValue = await encrypt('hello legacy', legacyCK)
      // A previous account's leftover witness must not survive the migration.
      const leftoverAnchor = await mintKeyringAnchor(await generateDEK(true))
      storedKeyringAnchor = leftoverAnchor

      const result = await recoverWithKey(clientFor(server), v1Phrase, { stepUpOtp: validStepUpOtp })

      if (result.outcome !== 'migrated') {
        throw new Error(`expected migrated, got ${result.outcome}`)
      }
      expect(result.recoveryKey.split(' ')).toHaveLength(24)
      expect(server.metadata?.schemeVersion).toBe(2)
      expect(server.deviceTrusted.get('test-device-id')).toBe(true)
      expect(isRecoveryPhrasePending()).toBe(true)
      const v1Dek = await unwrapDEK(storedDEKs.get('v1')!, storedAK!, 'v1')
      expect(await decrypt(legacyValue, v1Dek)).toBe('hello legacy')
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, storedAK!, '0')
      expect(storedKeyringAnchor).not.toEqual(leftoverAnchor)
      expect(await keyringAnchorOpens(storedKeyringAnchor!, dek0)).toBe(true)
    })

    it('refuses a phrase that does not open the v1 canary, before any further request', async () => {
      const { server } = await lostV1Account()

      await expect(
        recoverWithKey(clientFor(server), encodeRecoverySeed(generateRecoverySeed()), { stepUpOtp: validStepUpOtp }),
      ).rejects.toThrow('Invalid recovery key')

      expect(server.requests).toEqual(['GET /encryption/canary'])
      expect(server.metadata?.schemeVersion).toBe(1)
    })

    it('surfaces a refused code and owes no phrase', async () => {
      const { server, v1Phrase } = await lostV1Account()

      await expect(recoverWithKey(clientFor(server), v1Phrase, { stepUpOtp: '00000000' })).rejects.toBeInstanceOf(
        StepUpVerificationError,
      )

      expect(server.metadata?.schemeVersion).toBe(1)
      expect(storedAK).toBeNull()
      expect(isRecoveryPhrasePending()).toBe(false)
    })

    it('does not follow a winner when another device migrated first', async () => {
      const { server, legacyCK, v1Phrase } = await lostV1Account()
      const winnerState = createFakeServer()
      await seedV2Account(winnerState, await generateFullKeyPair(), legacyCK)
      server.winner = {
        metadata: winnerState.metadata!,
        envelopes: winnerState.envelopes,
        wrappedKeys: winnerState.wrappedKeys,
      }
      server.upgradeConflict = true

      await expect(recoverWithKey(clientFor(server), v1Phrase, { stepUpOtp: validStepUpOtp })).rejects.toBeInstanceOf(
        V1UpgradeRaceError,
      )

      expect(storedAK).toBeNull()
      expect(storedDEKs.size).toBe(0)
      expect(isRecoveryPhrasePending()).toBe(false)
    })

    it('never takes the v1 path on a device that already holds an account key', async () => {
      const { server, v1Phrase } = await lostV1Account()
      storedAK = await generateAK()

      await expect(recoverWithKey(clientFor(server), v1Phrase, { stepUpOtp: validStepUpOtp })).rejects.toThrow(
        'already holds an account key',
      )

      expect(server.requests).toEqual(['GET /encryption/canary'])
    })

    it('reports the lost race when the account was upgraded while this device waited for the code', async () => {
      const { server, legacyCK, v1Phrase } = await lostV1Account()
      await seedV2Account(server, await generateFullKeyPair(), legacyCK)

      await expect(recoverWithKey(clientFor(server), v1Phrase, { stepUpOtp: validStepUpOtp })).rejects.toBeInstanceOf(
        V1UpgradeRaceError,
      )
    })

    describe('requestV1RecoveryCode', () => {
      it('asks for the code with the possession proof the phrase opens', async () => {
        const { server, v1Phrase } = await lostV1Account()

        await requestV1RecoveryCode(clientFor(server), v1Phrase)

        expect(server.requests).toEqual(['GET /encryption/canary', 'POST /encryption/step-up/request'])
        expect(server.lastStepUpProof).toBe('legacy-secret-abc')
      })

      it('sends nothing for a phrase that does not open the v1 canary', async () => {
        const { server } = await lostV1Account()

        await expect(
          requestV1RecoveryCode(clientFor(server), encodeRecoverySeed(generateRecoverySeed())),
        ).rejects.toThrow('Invalid recovery key')

        expect(server.requests).toEqual(['GET /encryption/canary'])
      })

      it('reports the lost race once the account is on scheme 2', async () => {
        const { server, legacyCK, v1Phrase } = await lostV1Account()
        await seedV2Account(server, await generateFullKeyPair(), legacyCK)

        await expect(requestV1RecoveryCode(clientFor(server), v1Phrase)).rejects.toBeInstanceOf(V1UpgradeRaceError)
        expect(server.requests).toEqual(['GET /encryption/canary'])
      })
    })
  })

  describe('recoverWithKey', () => {
    it('re-derives the AK from the phrase, verifies the canary, and self-approves', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      // First device establishes the account + recovery phrase.
      storedKeyPair = kp
      const recoveryKey = await completeFirstDeviceSetup(clientFor(server))

      // Simulate a fresh device: clear local key material.
      storedKeyPair = null
      storedAK = null
      storedDEKs.clear()

      await recoverWithKey(clientFor(server), recoveryKey)

      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('0')).toBe(true)
    })

    it('rejects a wrong recovery phrase on the public-key comparison, before any further request', async () => {
      // The derivation is deterministic, so a wrong phrase is caught offline by
      // comparing against the stored public keys — no registration round trip.
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      await completeFirstDeviceSetup(clientFor(server))
      storedKeyPair = null
      storedAK = null
      storedDEKs.clear()
      server.requests.length = 0

      const wrongPhrase = encodeRecoverySeed(generateRecoverySeed())
      await expect(recoverWithKey(clientFor(server), wrongPhrase)).rejects.toThrow('Invalid recovery key')

      expect(server.requests).toEqual(['GET /encryption/canary'])
    })

    it('rejects a v2 account whose recovery slot was never written', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      server.metadata!.recoveryWrappedAk = null
      storedKeyPair = null

      await expect(recoverWithKey(clientFor(server), encodeRecoverySeed(generateRecoverySeed()))).rejects.toThrow(
        'has not finished upgrading',
      )
    })

    /**
     * A malicious server forces an established device to wipe its keys, then
     * serves an Account Key, DEK "0", canary and signing key of its own, with the
     * AK wrapped to the account's real recovery public keys. Those keys are
     * public, so the victim's correct phrase opens the envelope and every check
     * that compares one served artifact with another passes. Only material bound
     * to the phrase itself can expose the substitution.
     */
    const forgeServerEpoch = async (server: FakeServer): Promise<CryptoKey> => {
      const metadata = server.metadata!
      const attackerAK = await generateAK(true)
      const attackerDek0 = await generateDEK(true)
      const { canaryIv, canaryCtext, canaryKey } = await mintCanary(attackerAK, testUserId)
      const { publicKeySpki } = await deriveSigningKeyPair(canaryKey)
      server.wrappedKeys.clear()
      server.wrappedKeys.set(initialKeyId, await wrapDEK(attackerDek0, attackerAK, initialKeyId))
      server.metadata = {
        ...metadata,
        canaryIv,
        canaryCtext,
        signingPublicKey: publicKeySpki,
        recoveryWrappedAk: await wrapAK(
          attackerAK,
          await importPublicKey(metadata.recoveryEcdhPublicKey!),
          importMlKemPublicKey(metadata.recoveryMlkemPublicKey!),
          initialKeyId,
          metadata.keyVersion,
        ),
        // Self-consistent: signed with the canary key the attacker just minted.
        recoveryAttestation: await signRecoveryAttestation(canaryKey, {
          userId: testUserId,
          kdfSalt: metadata.kdfSalt!,
          recoveryEcdhPublicKey: metadata.recoveryEcdhPublicKey!,
          recoveryMlkemPublicKey: metadata.recoveryMlkemPublicKey!,
        }),
      }
      return attackerDek0
    }

    it('refuses a forged key set after a forced wipe, even with the correct phrase', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      const victimPhrase = await completeFirstDeviceSetup(clientFor(server))
      await wipeAsRevoked()
      await forgeServerEpoch(server)

      const wrongPhrase = encodeRecoverySeed(generateRecoverySeed())
      await expect(recoverWithKey(clientFor(server), wrongPhrase)).rejects.toThrow('Invalid recovery key')
      expectNothingAdopted(server)

      await expect(recoverWithKey(clientFor(server), victimPhrase)).rejects.toThrow(RecoveryContinuityError)
      expectNothingAdopted(server)
    })

    it('refuses the forged key set when the server withholds the seal', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      const victimPhrase = await completeFirstDeviceSetup(clientFor(server))
      await wipeAsRevoked()
      await forgeServerEpoch(server)
      server.metadata!.recoveryContinuity = null

      await expect(recoverWithKey(clientFor(server), victimPhrase)).rejects.toThrow(RecoveryContinuityError)
      expectNothingAdopted(server)
    })

    it('refuses a seal the server made for its own DEK "0" without the phrase', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      const victimPhrase = await completeFirstDeviceSetup(clientFor(server))
      await wipeAsRevoked()
      const attackerDek0 = await forgeServerEpoch(server)
      const attackerKeys = await deriveRecoveryKeyPairFromSeed(generateRecoverySeed(), server.metadata!.kdfSalt!)
      server.metadata!.recoveryContinuity = await sealRecoveryContinuity(
        attackerDek0,
        attackerKeys.continuityKey,
        testUserId,
      )

      await expect(recoverWithKey(clientFor(server), victimPhrase)).rejects.toThrow(RecoveryContinuityError)
      expectNothingAdopted(server)
    })

    it('recovers after a forced wipe when the server serves the real key set', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      // A silent rotation re-wraps DEK "0" and keeps the stored seal.
      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })
      const honestWrappedDek0 = server.wrappedKeys.get(initialKeyId)!
      await wipeAsRevoked()

      await recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))

      expect(server.deviceTrusted.get('recovered-device-id')).toBe(true)
      expect(storedKeyringAnchor).not.toBeNull()
      const dek0 = await unwrapDEK(honestWrappedDek0, storedAK!, initialKeyId)
      expect(await keyringAnchorOpens(storedKeyringAnchor!, dek0)).toBe(true)
    })

    it('refuses a seal left over from the previous phrase', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const previousSeal = server.metadata!.recoveryContinuity
      const newPhrase = await changeRecoveryPhrase(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })
      expect(server.metadata!.recoveryContinuity).not.toBe(previousSeal)
      await wipeAsRevoked()
      const currentSeal = server.metadata!.recoveryContinuity
      server.metadata!.recoveryContinuity = previousSeal

      await expect(recoverWithKey(clientFor(server), newPhrase)).rejects.toThrow(RecoveryContinuityError)
      expectNothingAdopted(server)

      server.metadata!.recoveryContinuity = currentSeal
      await recoverWithKey(clientFor(server), newPhrase)
      expect(server.deviceTrusted.get('recovered-device-id')).toBe(true)
    })

    it('still recovers a phrase minted before the seal existed', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak = await seedV2Account(server, kp, await generateDEK(true))
      server.metadata = {
        ...server.metadata!,
        kdfSalt: legacyRecoverySalt,
        recoveryEcdhPublicKey: await exportPublicKey(legacyRecoveryKeyPair.ecdhPublicKey),
        recoveryMlkemPublicKey: exportMlKemPublicKey(legacyRecoveryKeyPair.mlkemPublicKey),
        recoveryWrappedAk: await wrapAK(
          ak,
          legacyRecoveryKeyPair.ecdhPublicKey,
          legacyRecoveryKeyPair.mlkemPublicKey,
          initialKeyId,
          server.metadata!.keyVersion,
        ),
        recoveryContinuity: null,
      }
      await wipeAsRevoked()

      await recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))

      expect(server.deviceTrusted.get('recovered-device-id')).toBe(true)
    })

    it('marks the device unverified after recovering with a pre-seal phrase', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak = await seedV2Account(server, kp, await generateDEK(true))
      server.metadata = {
        ...server.metadata!,
        kdfSalt: legacyRecoverySalt,
        recoveryEcdhPublicKey: await exportPublicKey(legacyRecoveryKeyPair.ecdhPublicKey),
        recoveryMlkemPublicKey: exportMlKemPublicKey(legacyRecoveryKeyPair.mlkemPublicKey),
        recoveryWrappedAk: await wrapAK(
          ak,
          legacyRecoveryKeyPair.ecdhPublicKey,
          legacyRecoveryKeyPair.mlkemPublicKey,
          initialKeyId,
          server.metadata!.keyVersion,
        ),
        recoveryContinuity: null,
      }
      await wipeAsRevoked()

      await recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))

      expect(storedAK).not.toBeNull()
      expect(storedAKUnverified).toBe(true)
    })

    // The envelope POST is the remote commit: a restart after it adopts the
    // committed envelope through the approval path, so the marker must already be there.
    it('marks the device unverified before committing a pre-seal recovery', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak = await seedV2Account(server, kp, await generateDEK(true))
      server.metadata = {
        ...server.metadata!,
        kdfSalt: legacyRecoverySalt,
        recoveryEcdhPublicKey: await exportPublicKey(legacyRecoveryKeyPair.ecdhPublicKey),
        recoveryMlkemPublicKey: exportMlKemPublicKey(legacyRecoveryKeyPair.mlkemPublicKey),
        recoveryWrappedAk: await wrapAK(
          ak,
          legacyRecoveryKeyPair.ecdhPublicKey,
          legacyRecoveryKeyPair.mlkemPublicKey,
          initialKeyId,
          server.metadata!.keyVersion,
        ),
        recoveryContinuity: null,
      }
      await wipeAsRevoked()
      server.loseEnvelopePostWith = 500

      await expect(recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))).rejects.toThrow()

      expect(server.envelopes.has('recovered-device-id')).toBe(true)
      expect(storedAK).toBeNull()
      expect(storedAKUnverified).toBe(true)
    })

    it('leaves no marker after a sealed recovery', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await wipeAsRevoked()

      await recoverWithKey(clientFor(server), encodeRecoverySeed(new Uint8Array(32).fill(7)))

      expect(storedAK).not.toBeNull()
      expect(storedAKUnverified).toBe(false)
    })
  })

  describe('rotateAccountKey', () => {
    it('re-wraps the whole keyring (0, v1, 1) under the new AK', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true), ['1'])
      await checkApprovalAndUnwrap(clientFor(server)) // loads AK + stages keyring

      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // Every key_id is re-wrapped and unwraps under the new stored AK.
      for (const keyId of ['0', 'v1', '1']) {
        expect(storedDEKs.has(keyId)).toBe(true)
        const dek = await unwrapDEK(storedDEKs.get(keyId)!, storedAK!, keyId)
        expect(dek.algorithm.name).toBe('AES-GCM')
      }
    })

    /**
     * Pins the invariant every device's AK check depends on, at the only layer
     * that can break it. `assertRotateKeyCoverage` validates key_id SETS and
     * cannot see key material — the server holds no AK — so if a rotation ever
     * submitted FRESH material for `key_id "0"` the backend would accept it and
     * every established device on the account would refuse every future Account
     * Key, permanently and silently (THU-869). Nothing else would fail: not a
     * type, not the coverage check, not the rotation itself.
     */
    it('re-wraps DEK "0" rather than minting fresh material for it', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      const akBefore = storedAK!
      const rawBefore = await crypto.subtle.exportKey(
        'raw',
        await unwrapDEK(server.wrappedKeys.get(initialKeyId)!, akBefore, initialKeyId, true),
      )

      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // The wrapping changed; the key underneath did not.
      expect(server.wrappedKeys.get(initialKeyId)).not.toBe(undefined)
      expect(storedAK).not.toBe(akBefore)
      const rawAfter = await crypto.subtle.exportKey(
        'raw',
        await unwrapDEK(server.wrappedKeys.get(initialKeyId)!, storedAK!, initialKeyId, true),
      )
      expect(uint8ArrayToBase64(new Uint8Array(rawAfter))).toBe(uint8ArrayToBase64(new Uint8Array(rawBefore)))
    })

    it('re-anchors the recovery slot to the existing phrase without minting a new one', async () => {
      // The whole point of the indirection: the AK changes, the phrase does not.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const wrappedAkBefore = server.metadata!.recoveryWrappedAk

      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      expect(server.metadata!.kdfSalt).toBe(fixtureRecoverySalt)
      expect(server.metadata!.recoveryEcdhPublicKey).toBe(await exportPublicKey(fixtureRecoveryKeyPair.ecdhPublicKey))
      expect(server.metadata!.recoveryWrappedAk).not.toBe(wrappedAkBefore)
      // The unchanged phrase still opens the NEW account key.
      const recoveredAK = await unwrapAK(
        server.metadata!.recoveryWrappedAk!,
        fixtureRecoveryKeyPair.ecdhPrivateKey,
        fixtureRecoveryKeyPair.mlkemSecretKey,
      )
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, recoveredAK.ak, '0')
      expect(dek0.algorithm.name).toBe('AES-GCM')
    })

    // THU-865. A malicious server needs only to lie on GET /encryption/canary:
    // wrapping the new AK takes public keys alone, so a substituted recovery
    // keypair silently escrows the account to a phrase the attacker chose. The
    // attestation is verified against a signing key derived from LOCAL key
    // material, so the lie cannot be signed. Reproduced end to end by
    // e2e/e2ee/attacks/recovery-slot-substitution.spec.ts.
    it('aborts the re-anchor when the server substitutes the recovery public keys', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const legit = { ...server.metadata! }

      const attackerKeyPair = await deriveRecoveryKeyPairFromSeed(generateRecoverySeed(), fixtureRecoverySalt)
      server.metadata!.recoveryEcdhPublicKey = await exportPublicKey(attackerKeyPair.ecdhPublicKey)
      server.metadata!.recoveryMlkemPublicKey = exportMlKemPublicKey(attackerKeyPair.mlkemPublicKey)

      await expect(
        rotateAccountKey(clientFor(server), {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        }),
      ).rejects.toThrow(RecoveryAnchorError)

      // Nothing was wrapped to the attacker: the rotation never reached the server.
      expect(server.metadata!.recoveryWrappedAk).toBe(legit.recoveryWrappedAk)
      expect(server.metadata!.keyVersion).toBe(legit.keyVersion)
    })

    it('aborts the re-anchor when the served anchor carries no attestation', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      // Fail closed rather than adopting an unverifiable anchor — an account row
      // predating the attestation column re-anchors via changeRecoveryPhrase.
      server.metadata!.recoveryAttestation = null

      await expect(
        rotateAccountKey(clientFor(server), {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        }),
      ).rejects.toThrow(RecoveryAnchorError)
    })

    it('does not mark a recovery phrase pending — the user has nothing new to write down', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      await rotateAccountKey(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      expect(isRecoveryPhrasePending()).toBe(false)
    })

    it('throws instead of silently minting a phrase when the recovery slot is missing', async () => {
      // A v2 account with null recovery columns is broken, not a fresh account —
      // quietly issuing a new phrase mid-revoke would strand the user's old one.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      server.metadata!.recoveryEcdhPublicKey = null
      server.metadata!.recoveryMlkemPublicKey = null

      // The TYPE, not the wording: `describeRevokeFailure` routes this to the
      // recovery-phrase change, and it used to do so by matching on the prose.
      await expect(
        rotateAccountKey(clientFor(server), {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        }),
      ).rejects.toBeInstanceOf(MissingRecoverySlotError)
    })

    it('throws RotationStaleError and refreshes the AK on a 4xx', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      server.rotateStatus = 400

      await expect(
        rotateAccountKey(clientFor(server), {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        }),
      ).rejects.toBeInstanceOf(RotationStaleError)
    })

    it('does NOT treat a 401 as "someone rotated first"', async () => {
      // A session that expired mid-rotation is not evidence that the keyring
      // moved. Reading it as staleness ran `refreshAKForRotation` — a
      // server-driven key adoption — inside the emergency cut, and then told
      // the user to retry something guaranteed to fail the same way.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      server.rotateStatus = 401

      await expect(
        rotateAccountKey(clientFor(server), {
          listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
        }),
      ).rejects.not.toBeInstanceOf(RotationStaleError)
    })

    it('builds envelopes from the server list, skipping a trusted keyless bridge', async () => {
      // No `listTrustedDevices` seam here on purpose: this exercises the real
      // path, which asks the server who must be covered instead of reading the
      // PowerSync-synced `devices` table. A bridge is trusted but has no public
      // keys, so no envelope can exist for it — the server's coverage rule uses
      // the same predicate, so the rotation is accepted.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      server.deviceTrusted.set('bridge-1', true)

      await rotateAccountKey(clientFor(server))

      expect(server.envelopes.has('test-device-id')).toBe(true)
      expect(server.envelopes.has('bridge-1')).toBe(false)
    })
  })

  describe('changeRecoveryPhrase', () => {
    it('returns a phrase that opens the new AK, and marks it pending', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      const newPhrase = await changeRecoveryPhrase(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      expect(newPhrase.split(' ')).toHaveLength(24)
      expect(isRecoveryPhrasePending()).toBe(true)
      expect(server.metadata!.kdfSalt).not.toBe(fixtureRecoverySalt)
      // The returned phrase is the real one: it opens the recovery envelope the
      // server now holds, which in turn unwraps the live keyring.
      const rkp = await deriveRecoveryKeyPairFromSeed(decodeRecoveryKey(newPhrase), server.metadata!.kdfSalt!)
      const recoveredAK = await unwrapAK(server.metadata!.recoveryWrappedAk!, rkp.ecdhPrivateKey, rkp.mlkemSecretKey)
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, recoveredAK.ak, '0')
      expect(dek0.algorithm.name).toBe('AES-GCM')
      // The new phrase seals the same DEK "0".
      expect(kdfSaltRequiresContinuity(server.metadata!.kdfSalt!)).toBe(true)
      expect(
        await recoveryContinuityHolds(server.metadata!.recoveryContinuity!, dek0, rkp.continuityKey, testUserId),
      ).toBe(true)
    })

    it('still returns the new phrase when post-commit local staging fails', async () => {
      // The server already re-anchored the recovery slot, so the old phrase is
      // dead. A local IndexedDB failure must not swallow the only copy of the new one.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      failStoreAK = true

      const newPhrase = await changeRecoveryPhrase(clientFor(server), {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      expect(newPhrase.split(' ')).toHaveLength(24)
    })
  })

  describe('passkey slot', () => {
    const credentialId = 'passkey-credential'
    const prfOutput = new Uint8Array(32).fill(7)

    /** An established device on a seeded v2 account, holding the AK. */
    const establishedDevice = async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const listTrustedDevices = async () => [await deviceKeysFor(kp, 'test-device-id')]
      return { server, listTrustedDevices }
    }

    it('enrolls a new passkey as a sealed slot; the phrase survives', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      const recoveryEcdhBefore = server.metadata!.recoveryEcdhPublicKey

      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })

      expect(server.metadata!.passkeyCredentialId).toBe(credentialId)
      expect(server.metadata!.passkeyAttestation).toBeTruthy()
      expect(server.metadata!.recoveryEcdhPublicKey).toBe(recoveryEcdhBefore)
      const sealedKeyPair = await deriveSealedPasskeyKeyPair(prfOutput)
      expect(server.metadata!.passkeyEcdhPublicKey).toBe(await exportPublicKey(sealedKeyPair.ecdhPublicKey))
      const { ak } = await unwrapAK(
        server.metadata!.passkeyWrappedAk!,
        sealedKeyPair.ecdhPrivateKey,
        sealedKeyPair.mlkemSecretKey,
      )
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, ak, '0')
      expect(
        await passkeyContinuityHolds(
          server.metadata!.passkeyContinuity,
          dek0,
          sealedKeyPair.continuityKey,
          testUserId,
          credentialId,
        ),
      ).toBe(true)
    })

    it('refuses enrollment against a backend without passkey_continuity', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      server.omitPasskeyContinuity = true
      server.requests.length = 0

      await expect(
        enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices }),
      ).rejects.toThrow(PasskeyContinuityUnsupportedError)
      expect(server.requests.filter((request) => request !== 'GET /encryption/canary')).toEqual([])
    })

    /** An established device whose account carries a legacy passkey slot. */
    const establishedDeviceWithLegacySlot = async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak = await seedV2Account(server, kp, await generateDEK(true))
      await seedPasskeySlot(server, ak, credentialId, prfOutput, 'legacy')
      await checkApprovalAndUnwrap(clientFor(server))
      const listTrustedDevices = async () => [await deviceKeysFor(kp, 'test-device-id')]
      return { server, listTrustedDevices, ak }
    }

    const recoverySlotOf = (server: FakeServer) => {
      const { kdfSalt, recoveryEcdhPublicKey, recoveryMlkemPublicKey, recoveryContinuity } = server.metadata!
      return { kdfSalt, recoveryEcdhPublicKey, recoveryMlkemPublicKey, recoveryContinuity }
    }

    it('migrates a legacy passkey slot in one rotation and keeps the recovery slot byte for byte', async () => {
      const { server, listTrustedDevices } = await establishedDeviceWithLegacySlot()
      const recoveryBefore = recoverySlotOf(server)
      server.requests.length = 0

      expect(
        await migratePasskeyContinuity(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices }),
      ).toBe('sealed')

      expect(server.requests.filter((request) => request === 'POST /encryption/rotate')).toHaveLength(1)
      expect(recoverySlotOf(server)).toEqual(recoveryBefore)
      const sealedKeyPair = await deriveSealedPasskeyKeyPair(prfOutput)
      expect(server.metadata!.passkeyEcdhPublicKey).toBe(await exportPublicKey(sealedKeyPair.ecdhPublicKey))
      const { ak } = await unwrapAK(
        server.metadata!.recoveryWrappedAk!,
        fixtureRecoveryKeyPair.ecdhPrivateKey,
        fixtureRecoveryKeyPair.mlkemSecretKey,
      )
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, ak, '0')
      expect(
        await passkeyContinuityHolds(
          server.metadata!.passkeyContinuity,
          dek0,
          sealedKeyPair.continuityKey,
          testUserId,
          credentialId,
        ),
      ).toBe(true)
      expect(
        await recoveryContinuityHolds(
          server.metadata!.recoveryContinuity!,
          dek0,
          fixtureRecoveryKeyPair.continuityKey,
          testUserId,
        ),
      ).toBe(true)
    })

    it('refuses to migrate with a passkey that does not match the stored slot', async () => {
      const { server, listTrustedDevices } = await establishedDeviceWithLegacySlot()
      server.requests.length = 0

      await expect(
        migratePasskeyContinuity(
          clientFor(server),
          { credentialId, prfOutput: new Uint8Array(32).fill(3) },
          { listTrustedDevices },
        ),
      ).rejects.toThrow(PasskeyMismatchError)
      expect(server.requests).not.toContain('POST /encryption/rotate')
    })

    it('leaves an already sealed slot alone', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      server.requests.length = 0

      expect(
        await migratePasskeyContinuity(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices }),
      ).toBe('alreadySealed')
      expect(server.requests).not.toContain('POST /encryption/rotate')
    })

    it('keeps the passkey seal across a silent rotation', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      const seal = server.metadata!.passkeyContinuity

      await rotateAccountKey(clientFor(server), { listTrustedDevices })

      expect(server.metadata!.passkeyContinuity).toBe(seal)
    })

    it('clears the passkey seal on removal', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })

      await removePasskeySlot(clientFor(server), { listTrustedDevices })

      expect(server.metadata!.passkeyContinuity).toBeNull()
    })

    it('refuses a replayed legacy slot on the next rotation', async () => {
      const { server, listTrustedDevices } = await establishedDeviceWithLegacySlot()
      const legacy = { ...server.metadata! }
      await migratePasskeyContinuity(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      Object.assign(server.metadata!, {
        passkeyEcdhPublicKey: legacy.passkeyEcdhPublicKey,
        passkeyMlkemPublicKey: legacy.passkeyMlkemPublicKey,
        passkeyWrappedAk: legacy.passkeyWrappedAk,
        passkeyAttestation: legacy.passkeyAttestation,
        passkeyContinuity: null,
      })

      await expect(rotateAccountKey(clientFor(server), { listTrustedDevices })).rejects.toThrow(PasskeyAnchorError)
    })

    it.each(['phrase first', 'passkey first'] as const)(
      'migrates a legacy phrase and a legacy passkey on a trusted device, %s',
      async (order) => {
        const { server, listTrustedDevices, ak } = await establishedDeviceWithLegacySlot()
        const canaryKey = await unwrapCanaryKey(
          ak,
          testUserId,
          server.metadata!.canaryIv!,
          server.metadata!.canaryCtext!,
        )
        const recoveryEcdhPublicKey = await exportPublicKey(legacyRecoveryKeyPair.ecdhPublicKey)
        const recoveryMlkemPublicKey = exportMlKemPublicKey(legacyRecoveryKeyPair.mlkemPublicKey)
        server.metadata = {
          ...server.metadata!,
          kdfSalt: legacyRecoverySalt,
          recoveryEcdhPublicKey,
          recoveryMlkemPublicKey,
          recoveryWrappedAk: await wrapAK(
            ak,
            legacyRecoveryKeyPair.ecdhPublicKey,
            legacyRecoveryKeyPair.mlkemPublicKey,
            initialKeyId,
            server.metadata!.keyVersion,
          ),
          recoveryAttestation: await signRecoveryAttestation(canaryKey, {
            userId: testUserId,
            kdfSalt: legacyRecoverySalt,
            recoveryEcdhPublicKey,
            recoveryMlkemPublicKey,
          }),
          recoveryContinuity: null,
        }
        const migratePhrase = () => changeRecoveryPhrase(clientFor(server), { listTrustedDevices })
        const migratePasskey = () =>
          migratePasskeyContinuity(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })

        if (order === 'phrase first') {
          await migratePhrase()
          expect(server.metadata!.passkeyContinuity).toBeNull()
          await migratePasskey()
        } else {
          await migratePasskey()
          expect(server.metadata!.recoveryContinuity).toBeNull()
          await migratePhrase()
        }

        expect(server.metadata!.recoveryContinuity).toBeTruthy()
        expect(server.metadata!.passkeyContinuity).toBeTruthy()
      },
    )

    describe('on an unverified device', () => {
      it.each([
        [
          'approveDevice',
          (server: FakeServer) =>
            approveDevice(clientFor(server), 'pending-dev', 'ecdh', 'mlkem', {
              kind: 'fingerprint',
              fingerprint: 'fingerprint',
            }),
        ],
        ['enrollPasskey', (server: FakeServer) => enrollPasskey(clientFor(server), { credentialId, prfOutput })],
        [
          'migratePasskeyContinuity',
          (server: FakeServer) => migratePasskeyContinuity(clientFor(server), { credentialId, prfOutput }),
        ],
        ['changeRecoveryPhrase', (server: FakeServer) => changeRecoveryPhrase(clientFor(server))],
      ])('%s refuses before any request', async (_name, act) => {
        const { server } = await establishedDeviceWithLegacySlot()
        storedAKUnverified = true
        server.requests.length = 0

        await expect(act(server)).rejects.toThrow(UnverifiedAccountKeyError)
        expect(server.requests).toEqual([])
      })

      it('never builds a sealed recovery slot while the store carries the marker', async () => {
        const server = createFakeServer()
        storedKeyPair = await generateFullKeyPair()
        storedAKUnverified = true

        await expect(completeFirstDeviceSetup(clientFor(server))).rejects.toThrow(UnverifiedAccountKeyError)
        expect(server.requests).toEqual([])
      })
    })

    it('re-anchors the slot on a silent rotation — same keys, new wrapped AK', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      const before = { ...server.metadata! }

      await rotateAccountKey(clientFor(server), { listTrustedDevices })

      expect(server.metadata!.passkeyCredentialId).toBe(credentialId)
      expect(server.metadata!.passkeyEcdhPublicKey).toBe(before.passkeyEcdhPublicKey)
      expect(server.metadata!.passkeyWrappedAk).not.toBe(before.passkeyWrappedAk)
    })

    it('aborts the re-anchor when the server substitutes the passkey public keys', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      const keyVersion = server.metadata!.keyVersion

      const attacker = await derivePasskeyKeyPair(new Uint8Array(32).fill(9))
      server.metadata!.passkeyEcdhPublicKey = await exportPublicKey(attacker.ecdhPublicKey)
      server.metadata!.passkeyMlkemPublicKey = exportMlKemPublicKey(attacker.mlkemPublicKey)

      await expect(rotateAccountKey(clientFor(server), { listTrustedDevices })).rejects.toThrow(PasskeyAnchorError)
      expect(server.metadata!.keyVersion).toBe(keyVersion)
    })

    // Another device rotated between reading our canary key and reading the slot:
    // the slot is signed by a newer epoch. That's a retry, not a bad passkey.
    it('asks for a retry, not a passkey removal, when the slot is from a newer epoch', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      server.metadata!.passkeyAttestation = 'signed-by-a-newer-epoch'
      server.metadata!.keyVersion += 1
      const keyVersion = server.metadata!.keyVersion

      await expect(rotateAccountKey(clientFor(server), { listTrustedDevices })).rejects.toBeInstanceOf(
        RotationStaleError,
      )
      expect(server.metadata!.keyVersion).toBe(keyVersion)
      expect(storedKeyVersion).toBe(keyVersion)
    })

    it('removes the slot with a rotation that never reads it', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      server.metadata!.passkeyAttestation = 'tampered'

      const primaryBefore = server.metadata!.primaryKeyId
      await removePasskeySlot(clientFor(server), { listTrustedDevices })

      expect(server.metadata!.passkeyCredentialId).toBeNull()
      expect(server.metadata!.passkeyWrappedAk).toBeNull()
      // Like a device revocation: whoever opened the slot must not read later writes.
      expect(server.metadata!.primaryKeyId).not.toBe(primaryBefore)
    })

    it('keeps a valid slot through device revocation, re-wrapped to the new AK', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      const before = { ...server.metadata! }

      await revokeDeviceAndRotate(clientFor(server), 'other-device', { listTrustedDevices })

      expect(server.metadata!.passkeyCredentialId).toBe(credentialId)
      expect(server.metadata!.passkeyEcdhPublicKey).toBe(before.passkeyEcdhPublicKey)
      expect(server.metadata!.passkeyWrappedAk).not.toBe(before.passkeyWrappedAk)
    })

    it('never lets an unverifiable slot block device revocation — the slot is dropped', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      server.metadata!.passkeyAttestation = 'tampered'

      await revokeDeviceAndRotate(clientFor(server), 'other-device', { listTrustedDevices })

      expect(server.requests).toContain('POST /account/devices/other-device/revoke')
      expect(server.metadata!.passkeyCredentialId).toBeNull()
      expect(server.metadata!.passkeyWrappedAk).toBeNull()
    })

    // A trusted device can sign a slot over keys nobody can wrap to. That must not
    // turn into a way to stop every later revocation.
    it('drops a validly signed slot whose keys cannot be used, instead of blocking revocation', async () => {
      const { server } = await establishedDevice()
      const metadata = server.metadata!
      const canaryKey = await unwrapCanaryKey(storedAK!, testUserId, metadata.canaryIv!, metadata.canaryCtext!)
      const anchor = {
        userId: testUserId,
        credentialId: 'planted-credential',
        passkeyEcdhPublicKey: await exportPublicKey((await generateFullKeyPair()).ecdhPublicKey),
        passkeyMlkemPublicKey: exportMlKemPublicKey(new Uint8Array(1184).fill(0xff)),
      }
      Object.assign(metadata, {
        passkeyCredentialId: anchor.credentialId,
        passkeyEcdhPublicKey: anchor.passkeyEcdhPublicKey,
        passkeyMlkemPublicKey: anchor.passkeyMlkemPublicKey,
        passkeyWrappedAk: 'unusable',
        passkeyAttestation: await signPasskeyAttestation(canaryKey, anchor),
      })

      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(storedKeyPair!, 'test-device-id')],
      })

      expect(server.requests).toContain('POST /account/devices/other-device/revoke')
      expect(server.metadata!.passkeyCredentialId).toBeNull()
    })

    it('unlocks a fresh device with the passkey and self-approves', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      storedKeyPair = null
      storedAK = null
      storedDEKs.clear()

      await unlockWithPasskey(clientFor(server), { credentialId, prfOutput })

      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('0')).toBe(true)
      expect(server.requests).toContain('POST /devices/test-device-id/envelope')
    })

    it('rejects a different passkey on the public-key comparison, before any further request', async () => {
      const { server, listTrustedDevices } = await establishedDevice()
      await enrollPasskey(clientFor(server), { credentialId, prfOutput }, { listTrustedDevices })
      storedKeyPair = null
      storedAK = null
      storedDEKs.clear()
      server.requests.length = 0

      await expect(
        unlockWithPasskey(clientFor(server), { credentialId, prfOutput: new Uint8Array(32).fill(1) }),
      ).rejects.toThrow('cannot unlock sync')
      expect(server.requests).toEqual(['GET /encryption/canary'])
    })

    /** A seeded account with a passkey slot written by the test, then a wiped device. */
    const wipedDeviceWithSlot = async (format: 'legacy' | 'sealed', seal?: string | null) => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const ak = await seedV2Account(server, kp, await generateDEK(true))
      const { dek0 } = await seedPasskeySlot(server, ak, credentialId, prfOutput, format, seal)
      await wipeAsRevoked()
      server.requests.length = 0
      return { server, dek0 }
    }

    it('verifies a sealed passkey slot and leaves no marker', async () => {
      const { server } = await wipedDeviceWithSlot('sealed')

      await unlockWithPasskey(clientFor(server), { credentialId, prfOutput })

      expect(storedAK).not.toBeNull()
      expect(storedAKUnverified).toBe(false)
      expect(server.deviceTrusted.get('recovered-device-id')).toBe(true)
    })

    it('refuses a sealed slot whose seal was stripped, before adopting anything', async () => {
      const { server } = await wipedDeviceWithSlot('sealed', null)

      await expect(unlockWithPasskey(clientFor(server), { credentialId, prfOutput })).rejects.toThrow(
        PasskeyContinuityError,
      )
      expectNothingAdopted(server)
    })

    it('refuses a seal made for another credential', async () => {
      const { server, dek0 } = await wipedDeviceWithSlot('sealed')
      const { continuityKey } = await deriveSealedPasskeyKeyPair(prfOutput)
      server.metadata!.passkeyContinuity = await sealPasskeyContinuity(dek0, continuityKey, testUserId, 'other')

      await expect(unlockWithPasskey(clientFor(server), { credentialId, prfOutput })).rejects.toThrow(
        PasskeyContinuityError,
      )
      expectNothingAdopted(server)
    })

    it('refuses a seal made for another account', async () => {
      const { server, dek0 } = await wipedDeviceWithSlot('sealed')
      const { continuityKey } = await deriveSealedPasskeyKeyPair(prfOutput)
      server.metadata!.passkeyContinuity = await sealPasskeyContinuity(dek0, continuityKey, 'other-user', credentialId)

      await expect(unlockWithPasskey(clientFor(server), { credentialId, prfOutput })).rejects.toThrow(
        PasskeyContinuityError,
      )
      expectNothingAdopted(server)
    })

    it('refuses a tampered seal', async () => {
      const { server } = await wipedDeviceWithSlot('sealed')
      const [iv, ciphertext, mac] = server.metadata!.passkeyContinuity!.split(':')
      // The first character's bits are all significant; a trailing one may be padding.
      server.metadata!.passkeyContinuity = [iv, ciphertext, `${mac![0] === 'A' ? 'B' : 'A'}${mac!.slice(1)}`].join(':')

      await expect(unlockWithPasskey(clientFor(server), { credentialId, prfOutput })).rejects.toThrow(
        PasskeyContinuityError,
      )
      expectNothingAdopted(server)
    })

    it('refuses a legacy slot that carries a seal', async () => {
      const { server } = await wipedDeviceWithSlot('legacy', 'iv:ciphertext:mac')

      await expect(unlockWithPasskey(clientFor(server), { credentialId, prfOutput })).rejects.toThrow(
        PasskeyContinuityError,
      )
      expectNothingAdopted(server)
    })

    it('marks the device unverified before committing a legacy slot unlock', async () => {
      const { server } = await wipedDeviceWithSlot('legacy')
      server.loseEnvelopePostWith = 500

      await expect(unlockWithPasskey(clientFor(server), { credentialId, prfOutput })).rejects.toThrow()

      expect(storedAK).toBeNull()
      expect(storedAKUnverified).toBe(true)
    })

    it('unlocks a legacy slot as trust-on-first-use and marks the device unverified', async () => {
      const { server } = await wipedDeviceWithSlot('legacy')

      await unlockWithPasskey(clientFor(server), { credentialId, prfOutput })

      expect(storedAK).not.toBeNull()
      expect(storedAKUnverified).toBe(true)
    })
  })

  describe('finishDeviceLockout', () => {
    it('tags its failure post-cut, so the UI cannot report "nothing was changed"', async () => {
      // This function only ever runs after a revocation already committed, so a
      // bare error here reaches `describeRevokeFailure` as an unknown cause and
      // renders "Nothing was changed. The device was not revoked." — false on
      // every run. The tag is what makes the message state the real outcome.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      server.rotateStatus = 500

      // The TYPE only: which sentence that produces is `revoke-failure.test.ts`'s
      // to assert, and it already does for this exact error.
      await expect(finishDeviceLockout(clientFor(server))).rejects.toBeInstanceOf(LockoutIncompleteError)
    })
  })

  describe('revokeDeviceAndRotate', () => {
    it('revokes, rotates the DEK, and rotates the AK — leaving the phrase untouched', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // A fresh DEK became primary, and the whole keyring rides the new AK.
      expect(server.metadata?.primaryKeyId).toBe('1')
      for (const keyId of ['0', 'v1', '1']) {
        const dek = await unwrapDEK(storedDEKs.get(keyId)!, storedAK!, keyId)
        expect(dek.algorithm.name).toBe('AES-GCM')
      }
      // The device recorded the committed epoch, so a later app-init epoch check
      // sees it is current and does not needlessly re-adopt on every launch.
      expect(storedKeyVersion).toBe(server.metadata!.keyVersion)
      // Revocation is silent: same phrase, same salt, nothing owed to the user.
      expect(server.metadata!.kdfSalt).toBe(fixtureRecoverySalt)
      expect(isRecoveryPhrasePending()).toBe(false)
      const recoveredAK = await unwrapAK(
        server.metadata!.recoveryWrappedAk!,
        fixtureRecoveryKeyPair.ecdhPrivateKey,
        fixtureRecoveryKeyPair.mlkemSecretKey,
      )
      expect(await unwrapDEK(server.wrappedKeys.get('1')!, recoveredAK.ak, '1')).toBeDefined()
    })

    it('ignores a planted out-of-grammar key_id when allocating the new primary (THU-871)', async () => {
      // THE collision. A 17-digit key_id makes `max + 1 === max` under IEEE-754,
      // so the unfiltered allocator handed back the attacker's own id: the
      // server discarded the freshly minted DEK (ON CONFLICT DO NOTHING),
      // reported success, and moved the primary onto a row nobody holds the key
      // for — bricking every future write, permanently, because each later
      // rotation recomputed the same id. Filtering candidates through
      // `keyIdPattern` makes the planted row inert.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      // Carries a byte-copy of DEK '0's wrapping, so the row OPENS under the AK
      // and the re-wrap succeeds — isolating the collision from the separate
      // poison-pill defect that an unopenable row triggers.
      const planted = '10000000000000000'
      expect(String(Number.parseInt(planted, 10) + 1)).toBe(planted) // the arithmetic really does collide
      const dek0Wrapping = server.wrappedKeys.get(initialKeyId)!
      server.wrappedKeys.set(planted, dek0Wrapping)

      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // Allocated past the real counter, not onto the planted row, and the
      // primary points at a key this device actually minted.
      expect(server.metadata?.primaryKeyId).toBe('1')
      expect(server.wrappedKeys.has(planted)).toBe(true)
      expect(await unwrapDEK(server.wrappedKeys.get('1')!, storedAK!, '1')).toBeDefined()
    })

    it('is not blocked by a planted key_id at the top of the grammar (THU-871)', async () => {
      // The boundary case that highest-plus-one left open. `'9'.repeat(15)` is
      // itself grammar-valid, so filtering could not ignore it, and `max + 1`
      // produced a 16-digit id the server's own mint validation rejects — every
      // revocation then failed as "retry" forever. Allocating the smallest hole
      // instead steps over the planted row entirely.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      const planted = '9'.repeat(15)
      server.wrappedKeys.set(planted, server.wrappedKeys.get(initialKeyId)!)

      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // Allocated into the gap, well inside the grammar the server enforces.
      expect(server.metadata?.primaryKeyId).toBe('1')
      expect(isMintableKeyId(server.metadata!.primaryKeyId)).toBe(true)
      expect(await unwrapDEK(server.wrappedKeys.get('1')!, storedAK!, '1')).toBeDefined()
    })

    it('completes despite an unopenable keyring row, passing it through (THU-871)', async () => {
      // The poison-pill. One junk row used to throw inside `rewrapKeyring`, and
      // because revocation IS an AK rotation that permanently killed
      // cryptographic revocation AND "Change Recovery Phrase" for the account.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))

      // Wrapped under an AK nobody on this account holds.
      const junk = await wrapDEK(await generateDEK(true), await generateAK(true), 'poison')
      server.wrappedKeys.set('poison', junk)
      const versionBefore = server.metadata!.keyVersion

      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // The rotation went through: version bumped, a new primary was minted, and
      // the real keys moved to the new AK.
      expect(server.metadata!.keyVersion).toBe(versionBefore + 1)
      expect(server.metadata!.primaryKeyId).toBe('1')
      expect(await unwrapDEK(server.wrappedKeys.get(initialKeyId)!, storedAK!, initialKeyId)).toBeDefined()
      // The junk row kept its original blob — passed through, not dropped and not
      // deleted, so it remains repairable by a device holding the old AK.
      expect(server.wrappedKeys.get('poison')).toBe(junk)
    })

    it('leaves the previous phrase valid AND mints nothing when the rotation fails', async () => {
      // Regression, in two parts. The phrase half: the DEK rotation used to run
      // AFTER the AK rotation, so a failure invalidated the old phrase while the
      // new one was never returned — leaving the account with a phrase nobody
      // knows. The keyring half (THU-871): the DEK mint used to be its own
      // request, so a failed rotation still left a new row behind and every
      // retry added another one, ratcheting the keyring toward the size at
      // which no rotation fits. Folded into /encryption/rotate, one failure
      // leaves both untouched.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const originalPhrase = await completeFirstDeviceSetup(clientFor(server))
      const saltBefore = server.metadata!.kdfSalt
      const keyIdsBefore = [...server.wrappedKeys.keys()]
      server.rotateStatus = 500

      // Retried the way the UI asks the user to, to pin that it does not ratchet.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(
          revokeDeviceAndRotate(clientFor(server), 'other-device', {
            listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
          }),
        ).rejects.toThrow()
      }

      expect([...server.wrappedKeys.keys()]).toEqual(keyIdsBefore)
      // The AK rotation never ran, so the account still answers to the phrase
      // the user already wrote down.
      expect(server.metadata!.kdfSalt).toBe(saltBefore)
      storedKeyPair = null
      storedAK = null
      storedDEKs.clear()
      await recoverWithKey(clientFor(server), originalPhrase)
      expect(storedAK).not.toBeNull()
    })

    it('re-adopts the committed epoch when a transient local write fails post-commit', async () => {
      // The server commits the rotation, then a local IndexedDB write fails.
      // Because `storeAK` is the FIRST write, its failure used to leave the device
      // fully self-consistent on the OLD epoch: old AK, old pointer, the new
      // primary never staged. It kept writing `__enc:v2:0:` under a DEK the
      // just-revoked device still holds, and — being internally consistent — no
      // unwrap ever failed, so the codec's self-heal never fired. Revocation was
      // silently defeated for this device's writes. The fix re-adopts the
      // committed epoch from the server instead of swallowing the failure.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      expect(storedPrimaryKeyId).toBe('0')
      // A transient fault — the realistic trigger (quota / eviction / torn write).
      // The re-adoption retry lands on the second `storeAK`. A PERSISTENT fault
      // cannot be healed locally and must fail closed at the codec on next use;
      // surviving a restart under it needs the boot-time epoch check (C7 bundle).
      failStoreAKOnce = true

      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })

      // The server advanced to the freshly minted primary, and this device caught
      // up to it rather than silently staying on the stale primary '0'.
      expect(server.metadata?.primaryKeyId).toBe('1')
      expect(storedPrimaryKeyId).toBe('1')
      expect(storedDEKs.has('1')).toBe(true)
    })
  })

  describe('migrateToV2', () => {
    it('wraps only to local self keys despite forged self and sibling keys from the server', async () => {
      const server = createFakeServer()
      const local = await generateFullKeyPair()
      const substituted = await generateFullKeyPair()
      storedKeyPair = local
      await seedV1Account(server, local)
      const forged = {
        publicKey: await exportPublicKey(substituted.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(substituted.mlkemPublicKey),
      }
      server.devicePublicKeys.set('test-device-id', forged)
      server.devicePublicKeys.set('injected-sibling', forged)
      server.deviceTrusted.set('injected-sibling', true)
      const result = await migrateToV2(clientFor(server))
      expect(result.outcome).toBe('migrated')
      expect(server.requests).not.toContain('GET /encryption/envelope-targets')
      expect([...server.envelopes.keys()]).toEqual(['test-device-id'])
      await expect(
        unwrapAK(server.envelopes.get('test-device-id')!, local.ecdhPrivateKey, local.mlkemSecretKey),
      ).resolves.toMatchObject({ primaryKeyId: '0', keyVersion: 1 })
      expect(storedAKKeyVersion).toBe(1)
      await expect(
        unwrapAK(server.envelopes.get('test-device-id')!, substituted.ecdhPrivateKey, substituted.mlkemSecretKey),
      ).rejects.toThrow()
    })
    it('absorbs the v1 CK, mints a fresh primary, and migrates — legacy data still decrypts', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      // A real legacy value on the wire, encrypted with the v1 CK and NO AAD.
      const legacyValue = await encrypt('hello legacy', legacyCK)

      const result = await migrateToV2(clientFor(server))

      expect(result.outcome).toBe('migrated')
      if (result.outcome !== 'migrated') {
        throw new Error('expected migrated')
      }
      expect(result.recoveryKey.split(' ')).toHaveLength(24)
      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('0')).toBe(true)
      expect(storedDEKs.has('v1')).toBe(true)
      expect(server.metadata?.schemeVersion).toBe(2)

      // Dual-read: the absorbed "v1" slot decrypts the legacy value end-to-end.
      const v1Dek = await unwrapDEK(storedDEKs.get('v1')!, storedAK!, 'v1')
      const plaintext = await decrypt(legacyValue, v1Dek)
      expect(plaintext).toBe('hello legacy')

      // The migrated account carries a recovery slot the new phrase can open.
      const rkp = await deriveRecoveryKeyPairFromSeed(decodeRecoveryKey(result.recoveryKey), server.metadata!.kdfSalt!)
      expect(server.metadata!.recoveryEcdhPublicKey).toBe(await exportPublicKey(rkp.ecdhPublicKey))
      const recoveredAK = await unwrapAK(server.metadata!.recoveryWrappedAk!, rkp.ecdhPrivateKey, rkp.mlkemSecretKey)
      const dek0 = await unwrapDEK(server.wrappedKeys.get('0')!, recoveredAK.ak, '0')
      expect(kdfSaltRequiresContinuity(server.metadata!.kdfSalt!)).toBe(true)
      expect(
        await recoveryContinuityHolds(server.metadata!.recoveryContinuity!, dek0, rkp.continuityKey, testUserId),
      ).toBe(true)
    })

    it('follows after a 409 only when this device already has a valid recipient envelope', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)

      // Model an approval that issued a valid envelope before the losing device follows.
      const winnerState = createFakeServer()
      await seedV2Account(winnerState, kp, legacyCK)
      server.winner = {
        metadata: winnerState.metadata!,
        envelopes: winnerState.envelopes,
        wrappedKeys: winnerState.wrappedKeys,
      }
      server.upgradeConflict = true

      const result = await migrateToV2(clientFor(server), {
        getLegacyV1Sample: async () => null,
      })

      expect(result.outcome).toBe('followed')
      expect(storedAK).not.toBeNull() // obtained via the follower path
    })

    it('waits for verified approval after a 409 when the winner covered only itself', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      const winnerState = createFakeServer()
      await seedV2Account(winnerState, await generateFullKeyPair(), legacyCK)
      winnerState.envelopes.set('winning-device', winnerState.envelopes.get('test-device-id')!)
      winnerState.envelopes.delete('test-device-id')
      server.winner = {
        metadata: winnerState.metadata!,
        envelopes: winnerState.envelopes,
        wrappedKeys: winnerState.wrappedKeys,
      }
      server.upgradeConflict = true

      expect((await migrateToV2(clientFor(server))).outcome).toBe('awaiting-approval')
      expect(storedAK).toBeNull()
      expect(storedDEKs.size).toBe(0)
      expect(storedPrimaryKeyId).toBeNull()
      expect(isRecoveryPhrasePending()).toBe(false)
    })

    it('still returns the recovery phrase when post-commit local staging fails', async () => {
      // The server has already flipped scheme_version to 2 and anchored recovery
      // to the freshly minted phrase, so the old v1 phrase is dead and this new
      // one is the account's ONLY recovery. A local IndexedDB write failing after
      // that commit must not swallow it (and rethrow a "migration failed" that
      // hides a migration the server actually did): the phrase must reach the
      // caller. Device access self-heals via followToV2 on the next boot.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV1Account(server, kp)
      failStoreAK = true

      const result = await migrateToV2(clientFor(server))

      expect(result.outcome).toBe('migrated')
      if (result.outcome !== 'migrated') {
        throw new Error('expected migrated')
      }
      expect(result.recoveryKey.split(' ')).toHaveLength(24)
      // Non-vacuous: the server really committed the flip, so the phrase owed to
      // the user is the one recovery this now-v2 account has.
      expect(server.metadata?.schemeVersion).toBe(2)
      expect(isRecoveryPhrasePending()).toBe(true)
    })
  })

  describe('migrateToV2 — this device has no envelope yet', () => {
    it('reports awaiting-approval rather than surfacing the envelope 404', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV1Account(server, kp)
      // Enrolled but not yet approved: the row exists, the envelope does not.
      // Every device joining a v1 account passes through this state.
      server.envelopes.delete('test-device-id')

      const result = await migrateToV2(clientFor(server))

      expect(result.outcome).toBe('awaiting-approval')
      expect(server.metadata!.schemeVersion).toBe(1)
      expect(storedAK).toBeNull()
    })

    it('still propagates a non-404 failure from the envelope fetch', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV1Account(server, kp)
      server.failEnvelopeFetchWith = 503

      await expect(migrateToV2(clientFor(server))).rejects.toThrow(/503/)
    })
  })

  describe('migrateToV2 — forged v1 envelope (THU-877)', () => {
    /** A2 swaps BOTH the envelope and the canary, so the D1 possession proof is self-consistent. */
    const forgeEnvelopeAndCanary = async (server: FakeServer, kp: StoredKeyPair): Promise<void> => {
      const attackerCK = await generateDEK(true)
      const forgedCanary = await encrypt('thunderbolt-canary-v1:forged-secret', attackerCK)
      server.envelopes.set('test-device-id', await wrapLegacyCK(attackerCK, kp.ecdhPublicKey, kp.mlkemPublicKey))
      server.metadata!.canaryIv = forgedCanary.iv
      server.metadata!.canaryCtext = forgedCanary.ciphertext
    }

    it("aborts when the offered CK cannot decrypt the account's own legacy data", async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      const legacySample = await encrypt('hello legacy', legacyCK)
      await forgeEnvelopeAndCanary(server, kp)

      await expect(
        migrateToV2(clientFor(server), {
          getLegacyV1Sample: async () => legacySample,
        }),
      ).rejects.toThrow(/cannot decrypt this account's own legacy/)

      // Nothing committed: the account stays on v1 with its data intact, so the
      // migration retries cleanly once the server serves the genuine envelope.
      expect(server.metadata!.schemeVersion).toBe(1)
      expect(storedAK).toBeNull()
      expect(storedDEKs.has('v1')).toBe(false)
    })

    it('falls back to the CK this device kept from v1 when no legacy row has synced yet', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      // The genuine CK, retained through the non-destructive db bump. It can never
      // be absorbed (v1 stored it non-extractable) — only compared against.
      storedLegacyCK = legacyCK
      await forgeEnvelopeAndCanary(server, kp)

      await expect(
        migrateToV2(clientFor(server), {
          getLegacyV1Sample: async () => null,
        }),
      ).rejects.toThrow(/does not match the one this device kept from v1/)

      expect(server.metadata!.schemeVersion).toBe(1)
      expect(storedDEKs.has('v1')).toBe(false)
    })

    it('a genuine envelope still migrates, and the absorbed slot decrypts legacy data', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      const legacyValue = await encrypt('hello legacy', legacyCK)
      storedLegacyCK = legacyCK

      const result = await migrateToV2(clientFor(server), {
        getLegacyV1Sample: async () => legacyValue,
      })

      expect(result.outcome).toBe('migrated')
      const v1Dek = await unwrapDEK(storedDEKs.get('v1')!, storedAK!, 'v1')
      expect(await decrypt(legacyValue, v1Dek)).toBe('hello legacy')
    })

    it("does not block a legitimate migration on another account's leftover CK", async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      const legacyValue = await encrypt('hello legacy', legacyCK)

      // A previous account's CK, left behind by a wipe that threw and was
      // logged-and-continued (`src/lib/cleanup.ts`). The synced legacy row settles
      // the question first, so the stale local copy is never consulted — without
      // that ordering this migration would abort on a false mismatch.
      storedLegacyCK = await generateDEK(true)

      const result = await migrateToV2(clientFor(server), {
        getLegacyV1Sample: async () => legacyValue,
      })

      expect(result.outcome).toBe('migrated')
    })

    it('ACCEPTED RESIDUAL: with no legacy row and no local CK, a forged envelope is still absorbed', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV1Account(server, kp)
      storedLegacyCK = null
      await forgeEnvelopeAndCanary(server, kp)

      const result = await migrateToV2(clientFor(server), {
        getLegacyV1Sample: async () => null,
      })

      // Pinned deliberately: nothing local exists to verify against. Siblings
      // reject the poisoned keyring in `followToV2`, so it cannot spread. If a
      // signal the server does not author ever appears, this test is where it lands.
      expect(result.outcome).toBe('migrated')
    })
  })

  // Nothing here is forged: the server serves this account's real envelope and
  // real canary, so the CK the migrator unwraps IS the account key. What varies
  // is whether anything local can still prove that. The sampler can only ever
  // return a value that FAILED to decode (a successful decode is stored as
  // plaintext), so its pool is exactly the rows least likely to prove anything —
  // which is why a single unreadable one must not be able to refuse a genuine
  // key. It refused, and nothing commits, so the account re-aborted on every
  // launch forever (field-reported).
  describe('migrateToV2 — genuine CK, unopenable legacy row', () => {
    /**
     * A row this account can never read: a previous account's leftover, an upload
     * sealed under a stale cached CK, or a torn write. At the sampler it is
     * indistinguishable from a row that merely arrived before the CK was staged.
     */
    const orphanRow = async () => encrypt('orphan', await generateDEK(true))

    it('still refuses when nothing local can vouch for the offer (no retained CK)', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)

      // The offer is genuine, and provably so: it reads a row this account wrote.
      const realRow = await encrypt('hello legacy', legacyCK)
      expect(await decrypt(realRow, legacyCK)).toBe('hello legacy')

      await expect(
        migrateToV2(clientFor(server), {
          getLegacyV1Sample: orphanRow,
        }),
      ).rejects.toThrow(/cannot decrypt this account's own legacy/)

      // Wedged rather than degraded: nothing commits, so every later launch
      // repeats this — which is what makes it permanent without intervention.
      expect(server.metadata!.schemeVersion).toBe(1)
      expect(storedAK).toBeNull()
      expect(storedDEKs.has('v1')).toBe(false)
    })

    // Regression for the wedge above. A successful GCM open is proof — an auth
    // tag cannot be forged — so any positive settles the question, while a
    // failure is only evidence, the sampled row being possibly unreadable by
    // anyone. The retained CK is the strongest anchor there is (a server cannot
    // influence it), so a failing row defers to it rather than refusing outright.
    it('migrates when the retained v1 CK confirms the offer, whatever the sample says', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const { legacyCK } = await seedV1Account(server, kp)
      storedLegacyCK = legacyCK

      const result = await migrateToV2(clientFor(server), {
        getLegacyV1Sample: orphanRow,
      })

      expect(result.outcome).toBe('migrated')
      expect(storedDEKs.has('v1')).toBe(true)
      expect(server.metadata!.schemeVersion).toBe(2)
    })
  })

  describe('followToV2', () => {
    it.each([
      ['missing', null],
      ['invalid', 'invalid-attestation'],
    ] as const)(
      'rejects %s attestation on an otherwise-valid first adoption without any key writes',
      async (_label, attestation) => {
        const server = createFakeServer()
        const kp = await generateFullKeyPair()
        storedKeyPair = kp
        await seedV2Account(server, kp, await generateDEK(true))
        if (attestation === null) {
          seededDeviceAttestations.delete('test-device-id')
        } else {
          seededDeviceAttestations.set('test-device-id', attestation)
        }

        await expect(followToV2(clientFor(server), { getLegacyV1Sample: async () => null })).rejects.toMatchObject({
          reason: 'recipient-unverified',
        })
        expect(keyWrites).toEqual({ ak: 0, dek: 0, primary: 0, version: 0, witness: 0 })
        expect(storedAK).toBeNull()
        expect(storedDEKs.size).toBe(0)
        expect(storedPrimaryKeyId).toBeNull()
        expect(storedKeyVersion).toBeNull()
        expect(storedKeyringAnchor).toBeNull()
      },
    )

    it('unwraps the AK, stages the keyring, and passes the continuity check', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const legacyCK = await generateDEK(true)
      await seedV2Account(server, kp, legacyCK)
      const legacySample = await encrypt('continuity', legacyCK)

      const result = await followToV2(clientFor(server), { getLegacyV1Sample: async () => legacySample })

      expect(result.outcome).toBe('followed')
      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('v1')).toBe(true)
      // The epoch sealed in the followed envelope becomes this device's floor.
      expect(storedAKKeyVersion).toBe(1)
    })

    it('rejects a keyring whose "v1" slot cannot decrypt legacy data (continuity failure)', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const realCK = await generateDEK(true)
      await seedV2Account(server, kp, realCK)
      // Sample encrypted with a DIFFERENT key — the candidate "v1" slot can't read it.
      const impostorSample = await encrypt('tampered', await generateDEK(true))

      await expect(followToV2(clientFor(server), { getLegacyV1Sample: async () => impostorSample })).rejects.toThrow(
        'continuity check failed',
      )

      // Nothing persisted: a rejected keyring must not leave key material behind.
      expect(storedAK).toBeNull()
      expect(storedDEKs.size).toBe(0)
    })

    // Regression for the follower half of the same rule — the state a device
    // lands in once a sibling has migrated the account. The served "v1" slot is
    // genuine and this device's own retained CK proves it; an unreadable local
    // row must not be allowed to outvote that proof.
    it('follows when the retained v1 CK confirms the served slot, whatever the sample says', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const realCK = await generateDEK(true)
      await seedV2Account(server, kp, realCK)
      storedLegacyCK = realCK
      const orphanSample = await encrypt('orphan', await generateDEK(true))

      const result = await followToV2(clientFor(server), { getLegacyV1Sample: async () => orphanSample })

      expect(result.outcome).toBe('followed')
      expect(storedAK).not.toBeNull()
      expect(storedDEKs.has('v1')).toBe(true)
    })

    it('re-runs the continuity check on the next attempt after a rejection', async () => {
      // Regression: the keys used to be stored before the check, so a rejection
      // left an AK behind and `ensureV2Encryption` reported `already-v2` forever
      // — the check that had just failed never ran again.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      const impostorSample = await encrypt('tampered', await generateDEK(true))

      await expect(
        ensureV2Encryption(clientFor(server), { getLegacyV1Sample: async () => impostorSample }),
      ).rejects.toThrow('continuity check failed')

      // Second boot: still no AK, so the follower path (and the check) runs again.
      await expect(
        ensureV2Encryption(clientFor(server), { getLegacyV1Sample: async () => impostorSample }),
      ).rejects.toThrow('continuity check failed')
    })

    it('returns awaiting-approval when no envelope exists yet', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      server.envelopes.delete('test-device-id')

      const result = await followToV2(clientFor(server), { getLegacyV1Sample: async () => null })
      expect(result.outcome).toBe('awaiting-approval')
    })
  })

  describe('ensureV2Encryption', () => {
    it('returns already-v2 when a local AK exists', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      storedAK = await unwrapDeviceAK(server)

      const result = await ensureV2Encryption(clientFor(server))
      expect(result.outcome).toBe('already-v2')
    })

    it('returns not-applicable when there is no encryption metadata', async () => {
      const server = createFakeServer()
      storedKeyPair = await generateFullKeyPair()
      const result = await ensureV2Encryption(clientFor(server))
      expect(result.outcome).toBe('not-applicable')
    })

    it('follows when scheme is v2 and there is no local AK', async () => {
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      const legacyCK = await generateDEK(true)
      await seedV2Account(server, kp, legacyCK)

      const result = await ensureV2Encryption(clientFor(server), { getLegacyV1Sample: async () => null })
      expect(result.outcome).toBe('followed')
      expect(storedAK).not.toBeNull()
    })

    it('re-adopts at boot when the local AK is behind the committed epoch', async () => {
      // A PERSISTENT post-commit staging failure (the tail the transient re-adopt
      // above cannot heal) leaves this device holding a stale AK while the server
      // advanced — and it never self-heals, because a consistent old-epoch device
      // trips no unwrap failure. The boot check catches the lagging key_version
      // and re-adopts, so the device stops encoding under the old primary.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const staleVersion = storedKeyVersion

      // Rotate with a persistent local write fault: the server moves to the new
      // epoch, but this device's storeAK — and the catch's re-adoption retry —
      // both fail, so it stays on the old AK, pointer, and version.
      failStoreAK = true
      await revokeDeviceAndRotate(clientFor(server), 'other-device', {
        listTrustedDevices: async () => [await deviceKeysFor(kp, 'test-device-id')],
      })
      expect(storedPrimaryKeyId).toBe('0')
      expect(storedKeyVersion).toBe(staleVersion)
      expect(server.metadata!.keyVersion).toBeGreaterThan(staleVersion!)

      // IndexedDB recovers; the next app-init epoch check re-adopts the committed epoch.
      failStoreAK = false
      const result = await ensureV2Encryption(clientFor(server))

      expect(result.outcome).toBe('already-v2')
      expect(storedPrimaryKeyId).toBe('1')
      expect(storedDEKs.has('1')).toBe(true)
      expect(storedKeyVersion).toBe(server.metadata!.keyVersion)
      // The stored AK is genuinely the new one: it opens the server's new primary.
      expect(await unwrapDEK(server.wrappedKeys.get('1')!, storedAK!, '1')).toBeDefined()
    })

    it('does not re-adopt when the local AK is already current', async () => {
      // The boot check must not refresh a device that is already on the committed
      // epoch — local key_version == server, so nothing to do.
      const server = createFakeServer()
      const kp = await generateFullKeyPair()
      storedKeyPair = kp
      await seedV2Account(server, kp, await generateDEK(true))
      await checkApprovalAndUnwrap(clientFor(server))
      const akBefore = storedAK

      const result = await ensureV2Encryption(clientFor(server))

      expect(result.outcome).toBe('already-v2')
      // Untouched: a re-adoption would have stored a fresh AK object and moved the
      // pointer. Same object identity proves refreshAK was never called.
      expect(storedAK).toBe(akBefore)
      expect(storedPrimaryKeyId).toBe('0')
    })
  })

  describe('handleFullWipe', () => {
    it('clears all key material', async () => {
      storedKeyPair = await generateFullKeyPair()
      storedAK = await generateDEK()
      storedDEKs.set('0', 'blob')

      await handleFullWipe()

      expect(storedKeyPair).toBeNull()
      expect(storedAK).toBeNull()
      expect(storedDEKs.size).toBe(0)
    })
  })
})
