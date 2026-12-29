/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { boolean, index, integer, pgTable, primaryKey, smallint, text, timestamp } from 'drizzle-orm/pg-core'
import { passkey, user } from './auth-schema'
import { devicesTable } from './powersync-schema'

/**
 * Encryption tables — server-side only, never synced via PowerSync.
 * These tables store wrapped keys, the canary, and challenge nonces for E2E
 * encryption. Because they are not synced, adding/altering them is a plain
 * Drizzle migration (no `shared/powersync-tables.ts` change, no sync-rule edit,
 * no PowerSync two-PR flow — see plan §6.4).
 */

/**
 * One row per trusted device. Each device fetches only its own row via API.
 * `wrapped_ck` now carries the wrapped AK (v1 naming debt retained to avoid wire
 * churn — documented, not renamed; see plan Risk 12).
 *
 * `attestation` is what stops the server inventing a recipient. An AK envelope
 * is ANONYMOUS — wrapping needs only public keys, which the server stores — so a
 * row A2 writes straight into `devices` with its own keys is wrapped for by the
 * next rotation like any other device, and A2 unwraps the account key. The
 * attestation signs `userId ‖ deviceId ‖ device public keys` with the epoch's
 * canary-derived key, and a rotating device verifies it against a key derived
 * from its OWN material before wrapping anything. Exactly the shape THU-865 gave
 * the recovery slot, for the recipient type that never got it.
 *
 * It lives HERE rather than on `devices` for three reasons: it shares a lifecycle
 * with `wrapped_ck` (both are rewritten on every AK rotation, because the signing
 * key is epoch-scoped) rather than with the device's identity; `devices` is
 * PowerSync-synced and this is not; and a trusted-but-keyless row (a bridge, a v1
 * device that never published hybrid keys) can hold no envelope and needs no
 * attestation, so "every row here has one" is a rule that can be enforced.
 *
 * Nullable only for rows written before the column existed, which fail closed on
 * their next rotation — there are no such rows in production, since scheme 2 has
 * never shipped.
 */
export const envelopesTable = pgTable(
  'envelopes',
  {
    deviceId: text('device_id')
      .primaryKey()
      .references(() => devicesTable.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    wrappedCk: text('wrapped_ck').notNull(),
    attestation: text('attestation'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index('idx_envelopes_user_id').on(table.userId)],
)

/**
 * One row per user account. Stores the canary (v1: encrypted under CK; v2:
 * re-encrypted under the primary DEK), the KDF salt for recovery-seed →
 * recovery-keypair derivation, the ECDSA P-256 public key for challenge-response
 * verification, the recovery slot (see below), and the keyring pointers polled
 * by clients (`key_version` bumps on AK rotation; `primary_key_id` moves on DEK
 * rotation; `scheme_version` flips 1→2 on migration).
 *
 * The recovery phrase is a VIRTUAL DEVICE: the seed deterministically derives a
 * hybrid keypair whose PUBLIC halves live in `recovery_ecdh_public_key` /
 * `recovery_mlkem_public_key`, and `recovery_wrapped_ak` is the AK wrapped to
 * them exactly like a device envelope. That is what lets any trusted device
 * rotate the AK (wrapping needs only public keys) without invalidating the
 * user's phrase. All three are nullable: a pre-flip (scheme 1) account has none
 * of them until it upgrades.
 *
 * `recovery_attestation` (THU-865) is what makes that re-anchor safe. A silent
 * rotation reads the recovery PUBLIC keys back from this table, so a malicious
 * server could substitute its own and receive the new AK. Every write of the
 * recovery slot therefore signs `userId ‖ kdf_salt ‖ recovery public keys` with
 * the epoch's canary-derived signing key, and a rotating device verifies that
 * signature against a key it derives from its OWN key material before wrapping.
 * Nullable for the same pre-flip reason (and for v2 rows written before this
 * column existed, which fail closed on their next rotation).
 *
 * `recovery_continuity` seals DEK `"0"` to the phrase itself (an HMAC keyed by
 * the phrase over a sample encrypted under DEK `"0"`). The attestation above is
 * signed by whoever holds the current AK, which on a wiped device recovering
 * from the phrase could be the server's own key. The seal cannot be: the server
 * holds neither DEK `"0"` nor the phrase. Written only when a phrase is minted
 * and kept by same-key rotations. Null for phrases minted before it existed.
 *
 * The `passkey_*` columns are a second virtual device built the same way: a
 * passkey's PRF output deterministically derives a hybrid keypair, the AK is
 * wrapped to its public halves, and `passkey_attestation` anchors them exactly
 * like `recovery_attestation`. Unlike the recovery slot it is optional — all
 * five are null until the user enrolls their passkey, and cleared again when it
 * is removed. `passkey_continuity` seals DEK `"0"` to the passkey the way
 * `recovery_continuity` seals it to the phrase; it is null for a slot enrolled
 * before the seal existed, kept while the slot keys stay the same, and cleared
 * with the slot. `passkey_credential_id` names the `passkey` row the slot belongs
 * to (one passkey per account).
 *
 * `canary_secret_hash` is RETAINED (Decision B): it is the v1 CK-possession
 * anchor consumed by `/upgrade` — the migrator CK-decrypts `canary_ctext` to
 * recover `canarySecret` and the server verifies `hash(canarySecret)` against
 * this column before accepting the new AK. `signing_public_key`/`kdf_salt` are
 * nullable for the same pre-flip reason.
 */
export const encryptionMetadataTable = pgTable('encryption_metadata', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  canaryIv: text('canary_iv').notNull(),
  canaryCtext: text('canary_ctext').notNull(),
  canarySecretHash: text('canary_secret_hash'),
  signingPublicKey: text('signing_public_key'),
  kdfSalt: text('kdf_salt'),
  recoveryEcdhPublicKey: text('recovery_ecdh_public_key'),
  recoveryMlkemPublicKey: text('recovery_mlkem_public_key'),
  recoveryWrappedAk: text('recovery_wrapped_ak'),
  recoveryAttestation: text('recovery_attestation'),
  recoveryContinuity: text('recovery_continuity'),
  // A foreign key, so the passkey can't be deleted while its slot still opens
  // the AK — not even by a delete racing an enrollment.
  passkeyCredentialId: text('passkey_credential_id').references(() => passkey.credentialID),
  passkeyEcdhPublicKey: text('passkey_ecdh_public_key'),
  passkeyMlkemPublicKey: text('passkey_mlkem_public_key'),
  passkeyWrappedAk: text('passkey_wrapped_ak'),
  passkeyAttestation: text('passkey_attestation'),
  passkeyContinuity: text('passkey_continuity'),
  keyVersion: integer('key_version').default(1).notNull(),
  primaryKeyId: text('primary_key_id').default('0').notNull(),
  schemeVersion: smallint('scheme_version').default(1).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

/**
 * Versioned DEK keyring — one row per (key_id, user_id). `wrapped_key` is the
 * DEK wrapped (AES-KW) under the user's current AK. The DEK material for a
 * key_id is immutable; its AK-wrapping is mutable and MUST be rewritten for
 * EVERY key_id on each AK rotation (plan §2.4, Track A). Rows are retained,
 * never deleted — including the reserved `"v1"` absorbed-CK slot.
 */
export const wrappedKeysTable = pgTable(
  'wrapped_keys',
  {
    keyId: text('key_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    wrappedKey: text('wrapped_key').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.keyId, table.userId] }), index('idx_wrapped_keys_user_id').on(table.userId)],
)

/**
 * Org-escrow envelopes (THU-804 POC) — one row per user, the AK wrapped to the
 * operator's hybrid (P-256 + ML-KEM-768) escrow public key and bound to the user
 * id. Recovery is a standalone offline tool run by the operator holding the
 * private keys. Upserted inside the same transaction as setup/rotate/upgrade
 * whenever escrow is enabled. Rows are 0x02 envelopes, ~1.6 KB of base64.
 *
 * The server holds no escrow key at all (THU-866): the client wraps to the key
 * its own build pins, so the only thing stored here is opaque ciphertext. There
 * is deliberately no fingerprint column — the server cannot tell which public
 * key an envelope was wrapped to, so any fingerprint it recorded would be
 * a restatement of its own config masquerading as a fact about the blob. The
 * offline tool proves the wrap target by unwrapping.
 */
export const orgEnvelopesTable = pgTable('org_envelopes', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  wrappedAk: text('wrapped_ak').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
})

/**
 * Single-use challenge nonces for ECDSA proof-of-key-possession (replaces the
 * v1 static canary secret). A nonce is bound to (user, operation, device) and
 * is consumed exactly once before expiry. Swept periodically (plan Track A A7).
 */
export const challengeNoncesTable = pgTable(
  'challenge_nonces',
  {
    nonce: text('nonce').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    operation: text('operation').notNull(),
    deviceId: text('device_id').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    consumed: boolean('consumed').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_challenge_nonces_user_id').on(table.userId)],
)

/**
 * Relay for the short-code approval (commit-then-reveal): the pending device posts a commitment,
 * a trusted device answers with a challenge, the pending device reveals. Both devices check the
 * values themselves, so the server only enforces ordering and ownership here. One row per pending
 * device, overwritten by each new attempt; the row goes with the device (cascade).
 */
export const deviceApprovalSessionsTable = pgTable('device_approval_sessions', {
  deviceId: text('device_id')
    .primaryKey()
    .references(() => devicesTable.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull(),
  commitment: text('commitment').notNull(),
  challenge: text('challenge'),
  challengerDeviceId: text('challenger_device_id'),
  reveal: text('reveal'),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})
