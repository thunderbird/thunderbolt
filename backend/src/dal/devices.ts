/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { devicesTable, encryptionMetadataTable, envelopesTable, wrappedKeysTable } from '@/db/schema'
import { cliDeviceIdPrefix, isCliDeviceId } from '@shared/cli-device-id'
import { and, count, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { createHash } from 'crypto'

export { cliDeviceIdPrefix, isCliDeviceId }

/** Deterministic device id for a bridge, derived from (userId, nodeId). Keying the row on this
 * makes re-registration of the same bridge an idempotent upsert on (userId, nodeId) without a
 * dedicated unique constraint, and guarantees one account can never collide with another's id. */
export const bridgeDeviceIdPrefix = 'bridge-'
export const maxActiveDevicesPerUser = 10

/** Longest device id a request may carry: the `cli-` prefix plus a 36-character UUID. */
export const maxDeviceIdLength = cliDeviceIdPrefix.length + 36

/** Hold the per-account transaction lock while re-reading, counting, and mutating active devices. */
export const withUserDeviceRegistrationLock = async <Result>(
  database: Pick<typeof DbType, 'execute'>,
  userId: string,
  operation: () => Promise<Result>,
): Promise<Result> => {
  await database.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${userId})::bigint)`)
  return operation()
}

/** Return whether a device is a trusted, account-owned app or bridge device. */
export const isTrustedAppDevice = (
  device: { userId: string; deviceType: 'normal' | 'bridge' | 'cli'; trusted: boolean } | null,
  userId: string,
): boolean => device !== null && device.userId === userId && device.deviceType !== 'cli' && device.trusted

/** Return whether a device is a CLI that holds no keys yet (account-only, never approved). */
export const isUnenrolledCliDevice = (device: { deviceType: 'normal' | 'bridge' | 'cli'; publicKey: string | null }) =>
  device.deviceType === 'cli' && !device.publicKey

/**
 * Return whether a device is an account-owned regular (`normal`) app device waiting
 * for approval. Bridges never qualify, and revocation is the caller's to check.
 */
export const isPendingRegularAppDevice = (
  device: {
    userId: string
    deviceType: 'normal' | 'bridge' | 'cli'
    trusted: boolean
    approvalPending: boolean
  } | null,
  userId: string,
): boolean =>
  device !== null &&
  device.userId === userId &&
  device.deviceType === 'normal' &&
  !device.trusted &&
  device.approvalPending

export const bridgeDeviceId = (userId: string, nodeId: string) =>
  `${bridgeDeviceIdPrefix}${createHash('sha256').update(`${userId}:${nodeId}`).digest('hex')}`

/** Get a device by ID. Returns userId, name, trusted, approvalPending, publicKey, and revokedAt, or null if not found. */
export const getDeviceById = async (database: QueryableDatabase, deviceId: string) =>
  database
    .select({
      userId: devicesTable.userId,
      name: devicesTable.name,
      trusted: devicesTable.trusted,
      approvalPending: devicesTable.approvalPending,
      publicKey: devicesTable.publicKey,
      mlkemPublicKey: devicesTable.mlkemPublicKey,
      revokedAt: devicesTable.revokedAt,
      deviceType: devicesTable.deviceType,
    })
    .from(devicesTable)
    .where(eq(devicesTable.id, deviceId))
    .limit(1)
    .then((rows) => rows[0] ?? null)

/**
 * How stale `lastSeen` may get before a sync token request rewrites it. Every write to a device row
 * adds a version to PowerSync's parameter history (the row feeds `active_device_account`), which
 * PowerSync's Postgres storage never compacts, so a write per token refresh slows every checkpoint.
 */
export const deviceLastSeenRefreshMs = 60 * 60 * 1000

/**
 * Records a sync token request on the device's own row: sets `lastSeen`, `name` and, when given,
 * `appVersion`, but only when `name` or `appVersion` changed or `lastSeen` is older than
 * {@link deviceLastSeenRefreshMs}. Returns the updated rows, empty when nothing needed writing.
 */
export const touchDevice = (
  database: QueryableDatabase,
  device: { id: string; userId: string; name: string; appVersion?: string },
  now = new Date(),
) =>
  database
    .update(devicesTable)
    .set({ lastSeen: now, name: device.name, ...(device.appVersion ? { appVersion: device.appVersion } : {}) })
    .where(
      and(
        eq(devicesTable.id, device.id),
        eq(devicesTable.userId, device.userId),
        or(
          isNull(devicesTable.lastSeen),
          lt(devicesTable.lastSeen, new Date(now.getTime() - deviceLastSeenRefreshMs)),
          sql`${devicesTable.name} IS DISTINCT FROM ${device.name}`,
          ...(device.appVersion ? [sql`${devicesTable.appVersion} IS DISTINCT FROM ${device.appVersion}`] : []),
        ),
      ),
    )
    .returning()

/**
 * Create or touch a server-owned CLI device without converting collisions or reviving tombstones.
 *
 * A conflict changes only the display fields, so a registration cannot wipe or take over an enrolment.
 */
export const upsertCliDevice = async (
  database: QueryableDatabase,
  device: {
    id: string
    userId: string
    name: string
    lastSeen: Date
    createdAt: Date
    appVersion: string
  },
) => {
  const displayFields = {
    name: device.name,
    lastSeen: device.lastSeen,
    appVersion: device.appVersion,
  }
  const accountOnlyFields = {
    deviceType: 'cli' as const,
    trusted: true,
    approvalPending: false,
    publicKey: null,
    mlkemPublicKey: null,
    nodeId: null,
    nodeIdAttestedAt: null,
  }

  return database
    .insert(devicesTable)
    .values({
      id: device.id,
      userId: device.userId,
      createdAt: device.createdAt,
      ...displayFields,
      ...accountOnlyFields,
    })
    .onConflictDoUpdate({
      target: devicesTable.id,
      set: displayFields,
      setWhere: and(
        eq(devicesTable.userId, device.userId),
        eq(devicesTable.deviceType, 'cli'),
        isNull(devicesTable.revokedAt),
      ),
    })
    .returning()
}

/**
 * Put a pending CLI back to account-only (trusted, no keys): the outcome of a deny or a cancel.
 * Matches only an untrusted, non-revoked CLI of this user. The caller deletes the envelope in the
 * same transaction, so keys are never cleared while an envelope sealed to them survives.
 */
export const resetCliEnrolment = async (
  database: QueryableDatabase,
  deviceId: string,
  userId: string,
  /** Only reset the registration this `lastSeen` belongs to, so a late cancel cannot reset a newer request. */
  expectedLastSeen?: Date,
) =>
  database
    .update(devicesTable)
    .set({
      trusted: true,
      approvalPending: false,
      publicKey: null,
      mlkemPublicKey: null,
      nodeId: null,
      nodeIdAttestedAt: null,
    })
    .where(
      and(
        eq(devicesTable.id, deviceId),
        eq(devicesTable.userId, userId),
        eq(devicesTable.deviceType, 'cli'),
        eq(devicesTable.trusted, false),
        isNull(devicesTable.revokedAt),
        ...(expectedLastSeen ? [eq(devicesTable.lastSeen, expectedLastSeen)] : []),
      ),
    )
    .returning()

/** Revoke a device for a specific user. Sets revokedAt timestamp and clears approval state.
 * Also clears the iroh P2P binding (node_id/node_id_attested_at) so the revoked endpoint
 * identity stops syncing and a bridge operator's allowlist entry for it goes stale.
 * Only matches non-revoked devices so re-revoking is a no-op. */
export const revokeDevice = async (database: QueryableDatabase, deviceId: string, userId: string) =>
  database
    .update(devicesTable)
    .set({ revokedAt: new Date(), trusted: false, approvalPending: false, nodeId: null, nodeIdAttestedAt: null })
    .where(and(eq(devicesTable.id, deviceId), eq(devicesTable.userId, userId), isNull(devicesTable.revokedAt)))
    .returning()

/**
 * Must run inside the caller's migration transaction so envelope removal and sibling demotion roll back together.
 *
 * `siblings` sets what the other regular devices become. `pending` (the migrator): trusted ones return to verified
 * approval. `untrusted` (recovery with the v1 phrase): none stays trusted or pending, even one already waiting — it may
 * be the very device that was lost or a leftover from a failed attempt, so nothing should prompt to approve it until it
 * registers again. A waiting device sees this as a deny.
 */
export const requireMigrationSiblingApproval = async (
  database: QueryableDatabase,
  userId: string,
  callerDeviceId: string,
  siblings: 'pending' | 'untrusted' = 'pending',
): Promise<void> => {
  const regularSiblings = and(
    eq(devicesTable.userId, userId),
    ne(devicesTable.id, callerDeviceId),
    eq(devicesTable.deviceType, 'normal'),
    isNull(devicesTable.revokedAt),
  )
  await database
    .delete(envelopesTable)
    .where(
      and(
        eq(envelopesTable.userId, userId),
        inArray(
          envelopesTable.deviceId,
          database.select({ id: devicesTable.id }).from(devicesTable).where(regularSiblings),
        ),
      ),
    )
  if (siblings === 'untrusted') {
    await database
      .update(devicesTable)
      .set({ trusted: false, approvalPending: false, nodeId: null, nodeIdAttestedAt: null })
      .where(regularSiblings)
    return
  }
  await database
    .update(devicesTable)
    .set({ trusted: false, approvalPending: true, nodeId: null, nodeIdAttestedAt: null })
    .where(and(regularSiblings, eq(devicesTable.trusted, true)))
}

/** Mark a device as trusted and clear pending state. Called when an envelope is stored for the device.
 * Excludes revoked devices to prevent zombie state from a concurrent revoke transaction.
 * Requires `approvalPending=true` to guard against the deny→approve race: if denyDevice committed
 * first and cleared approvalPending, this UPDATE is a no-op so a denied device cannot be silently
 * trusted (Finding E).
 * Returns updated rows so callers can detect the 0-row case (concurrent revoke or deny commits
 * between the in-tx target read and this UPDATE). */
export const markDeviceTrusted = async (database: QueryableDatabase, deviceId: string, userId: string) =>
  database
    .update(devicesTable)
    .set({ trusted: true, approvalPending: false })
    .where(
      and(
        eq(devicesTable.id, deviceId),
        eq(devicesTable.userId, userId),
        eq(devicesTable.approvalPending, true),
        isNull(devicesTable.revokedAt),
      ),
    )
    .returning()

/** Count active (trusted, non-revoked) devices for a user.
 * Pending and limbo devices do NOT count toward the device cap (THU-502).
 *
 * The default `'approved'` scope also leaves out bridge rows. `registerBridgeDevice` inserts
 * them trusted for any credential of the account, with no approval from a trusted device, so
 * they must not take the slots that approving a device or registering a CLI checks. Only
 * bridge registration itself counts `'all'`, which keeps the number of bridge rows bounded by
 * the same cap as before. */
export const countActiveDevices = async (
  database: QueryableDatabase,
  userId: string,
  scope: 'all' | 'approved' = 'approved',
) => {
  const rows = await database
    .select({ count: count() })
    .from(devicesTable)
    .where(
      and(
        eq(devicesTable.userId, userId),
        eq(devicesTable.trusted, true),
        isNull(devicesTable.revokedAt),
        ...(scope === 'approved' ? [ne(devicesTable.deviceType, 'bridge')] : []),
      ),
    )
  return rows[0]?.count ?? 0
}

/** Deny a pending device by clearing approval_pending, and clear its iroh P2P binding
 * (node_id/node_id_attested_at) so a denied device stops being dialable — mirroring
 * revokeDevice. The trusted=false guard prevents a TOCTOU race from revoking a
 * concurrently-approved device. */
export const denyDevice = async (
  database: typeof DbType,
  deviceId: string,
  userId: string,
  /**
   * Compare-and-swap guard: only clear the pending flag if the row still carries
   * this `lastSeen`. `registerDevice` stamps a fresh `lastSeen` on every
   * (re)registration and returns it, so a cancel issued for an EARLIER request
   * matches nothing and becomes a no-op instead of destroying the newer one.
   * Omit to clear unconditionally (an approver denying someone else's device).
   */
  expectedLastSeen?: Date,
) =>
  database
    .update(devicesTable)
    .set({ approvalPending: false, nodeId: null, nodeIdAttestedAt: null })
    .where(
      and(
        eq(devicesTable.id, deviceId),
        eq(devicesTable.userId, userId),
        eq(devicesTable.trusted, false),
        ne(devicesTable.deviceType, 'cli'),
        ...(expectedLastSeen ? [eq(devicesTable.lastSeen, expectedLastSeen)] : []),
      ),
    )
    .returning()

/**
 * Bind a device to an iroh P2P endpoint identity (node_id) and stamp the attestation time.
 * Only matches non-revoked devices that are trusted or still pending approval — a DENIED device
 * (trusted=false, approval_pending=false) is excluded so a denied peer cannot be re-bound after
 * denyDevice cleared its node_id, and a revoked device cannot be re-bound either.
 * Returns updated rows so callers can detect the 0-row (not found / revoked / denied) case.
 */
export const setDeviceNodeId = async (database: typeof DbType, deviceId: string, userId: string, nodeId: string) =>
  database
    .update(devicesTable)
    .set({ nodeId, nodeIdAttestedAt: new Date() })
    .where(
      and(
        eq(devicesTable.id, deviceId),
        eq(devicesTable.userId, userId),
        isNull(devicesTable.revokedAt),
        ne(devicesTable.deviceType, 'cli'),
        or(eq(devicesTable.trusted, true), eq(devicesTable.approvalPending, true)),
      ),
    )
    .returning()

/**
 * List the account's iroh allowlist: the endpoint identities (node_id) of every trusted,
 * non-revoked device that has bound one. Scoped to `userId`, so it never returns another
 * account's rows. A headless bridge fetches this (bearer-auth) to auto-allow normal app
 * devices on the account without embedding PowerSync or holding the E2EE Content Key.
 * Denied/pending devices are excluded (only `trusted` rows), as are revoked ones, CLI rows,
 * and rows with a null node_id.
 */
export const getTrustedNodeIds = async (database: typeof DbType, userId: string) =>
  database
    .select({ nodeId: devicesTable.nodeId, deviceType: devicesTable.deviceType })
    .from(devicesTable)
    .where(
      and(
        eq(devicesTable.userId, userId),
        eq(devicesTable.trusted, true),
        isNull(devicesTable.revokedAt),
        isNotNull(devicesTable.nodeId),
        ne(devicesTable.deviceType, 'cli'),
      ),
    )

/**
 * List envelope-capable recipients for AK rotation: trusted,
 * non-revoked, and holding both hybrid public keys. Rotation coverage validation
 * requires the caller to supply a new-AK envelope for
 * exactly this set (a missing one locks a device out; an extra one hands the new
 * AK to a revoked/pending device).
 *
 * The public-key predicate is load-bearing, not a nicety. An envelope is
 * `wrapAK(ak, ecdhPublicKey, mlkemPublicKey)` — with either key null the client
 * CANNOT construct one, so demanding coverage for such a device is a requirement
 * that can never be satisfied and every rotation fails with a 400.
 * Bridges are exactly that case: `registerBridge` inserts them trusted and
 * non-revoked with no public keys at all. A not-yet-migrated v1 device that has
 * never published v2 keys is the other.
 *
 * Relaxing coverage here cannot leak the AK — it only stops requiring envelopes
 * for devices that are incapable of receiving one. Such a device gets its
 * envelope the normal way (approval or recovery) once it publishes keys.
 */
export const listEnvelopeCapableDevices = async (database: QueryableDatabase, userId: string) =>
  database
    .select({
      id: devicesTable.id,
      publicKey: devicesTable.publicKey,
      mlkemPublicKey: devicesTable.mlkemPublicKey,
      // LEFT join: the attestation travels with the keys so a rotating device can
      // verify the recipient before wrapping. Null for a device whose envelope
      // predates the column, which fails closed on the rotating client. Its
      // locally derived verification key is independent of server metadata;
      // the backend's approval-time signature check only protects honest-server races.
      attestation: envelopesTable.attestation,
    })
    .from(devicesTable)
    .leftJoin(envelopesTable, eq(envelopesTable.deviceId, devicesTable.id))
    .where(
      and(
        eq(devicesTable.userId, userId),
        eq(devicesTable.trusted, true),
        isNull(devicesTable.revokedAt),
        isNotNull(devicesTable.publicKey),
        isNotNull(devicesTable.mlkemPublicKey),
      ),
    )

/**
 * Ids only, derived from {@link listEnvelopeCapableDevices} so the coverage
 * validator and the endpoint clients build envelopes from can never disagree
 * about which devices must be covered.
 */
export const listEnvelopeCapableDeviceIds = async (database: QueryableDatabase, userId: string) =>
  (await listEnvelopeCapableDevices(database, userId)).map((row) => row.id)

/**
 * Revoked devices that were never cryptographically locked out (THU-887): ones
 * revoked AFTER the account's last AK rotation, so the AK they still hold is
 * the live one. Cutting server access and replacing the AK are two operations
 * and the second can fail; this is what makes an outstanding rotation an
 * observable account fact rather than an invisible half-state.
 *
 * THE PRIMARY-DEK MINT IS THE LOCKOUT CLOCK. Revocation's forward-secrecy bite
 * is not the AK rotation alone — a revoked device keeps the DEKs it already
 * cached, so it can still read future writes sealed under the SAME primary DEK.
 * What actually locks it out is minting a NEW primary DEK it never had. So the
 * clock is the `created_at` of the CURRENT primary DEK row (the one
 * `encryption_metadata.primary_key_id` points at): a device revoked after that
 * mint is still awaiting lockout, because no newer mint has locked it out.
 *
 * `MAX(updated_at)` over the keyring was WRONG here: every AK rotation re-wraps
 * every row and bumps `updated_at`, including a recovery-phrase change, which
 * rotates the AK but mints NO new primary DEK. That cleared this list while the
 * revoked device could still read future writes under the unchanged primary —
 * "Finish securing" reported done when it was not.
 *
 * Returns ids the SERVER derived, so a revocation that failed on one device is
 * visible to every other one. An account with no keyring / no primary row
 * (pre-E2EE) yields nothing: the scalar subquery is then NULL and the
 * comparison is false.
 */
export const listDevicesAwaitingLockout = async (database: QueryableDatabase, userId: string): Promise<string[]> => {
  const rows = await database
    .select({ id: devicesTable.id })
    .from(devicesTable)
    .where(
      and(
        eq(devicesTable.userId, userId),
        isNotNull(devicesTable.revokedAt),
        sql`${devicesTable.revokedAt} > (
          SELECT ${wrappedKeysTable.createdAt}
          FROM ${wrappedKeysTable}
          JOIN ${encryptionMetadataTable}
            ON ${encryptionMetadataTable.userId} = ${wrappedKeysTable.userId}
           AND ${encryptionMetadataTable.primaryKeyId} = ${wrappedKeysTable.keyId}
          WHERE ${wrappedKeysTable.userId} = ${userId}
        )`,
      ),
    )
  return rows.map((row) => row.id)
}

/**
 * Register (or idempotently re-register) a BRIDGE device on the caller's account.
 * A bridge is a device with `device_type='bridge'`, keyed by its server NodeId. The user
 * deliberately added their own ACP/MCP bridge, so it is inserted trusted and non-revoked.
 * `device_type` is set here on the server — clients can never set it (it's deny-listed from
 * PowerSync upload). The row id is derived from (userId, nodeId), so re-adding the same bridge
 * upserts the same row instead of duplicating. The `bridge-` id namespace is reserved from client
 * uploads (see powersync.ts), so the conflict is always the caller's own row.
 *
 * A REVOKED bridge is never silently resurrected: `setWhere` requires `revoked_at IS NULL`, so an
 * upsert onto a revoked row updates nothing and `.returning()` is empty — mirroring how a revoked
 * normal device is refused re-registration. Callers treat the empty result as "revoked".
 */
export const registerBridgeDevice = async (
  database: QueryableDatabase,
  bridge: { userId: string; nodeId: string; name: string },
) => {
  const now = new Date()
  const fields = {
    name: bridge.name,
    deviceType: 'bridge' as const,
    trusted: true,
    approvalPending: false,
    nodeId: bridge.nodeId,
    nodeIdAttestedAt: now,
    lastSeen: now,
  }
  return database
    .insert(devicesTable)
    .values({ id: bridgeDeviceId(bridge.userId, bridge.nodeId), userId: bridge.userId, createdAt: now, ...fields })
    .onConflictDoUpdate({
      target: devicesTable.id,
      set: fields,
      setWhere: and(eq(devicesTable.userId, bridge.userId), isNull(devicesTable.revokedAt)),
    })
    .returning()
}

/** Permanently remove a revoked bridge owned by `userId`.
 * Guards all eligibility conditions in the DELETE so callers cannot remove active or normal devices. */
export const deleteRevokedBridgeDevice = async (database: QueryableDatabase, deviceId: string, userId: string) =>
  database
    .delete(devicesTable)
    .where(
      and(
        eq(devicesTable.id, deviceId),
        eq(devicesTable.userId, userId),
        eq(devicesTable.deviceType, 'bridge'),
        isNotNull(devicesTable.revokedAt),
      ),
    )
    .returning()

/**
 * Register a device with a public key for encryption.
 * Used during the encryption setup flow when the FE sends POST /devices.
 * Inserts as untrusted (default); on conflict updates publicKey and lastSeen.
 */
export const registerDevice = async (
  database: QueryableDatabase,
  device: { id: string; userId: string; name: string; publicKey: string; mlkemPublicKey: string },
) =>
  database
    .insert(devicesTable)
    .values({
      id: device.id,
      userId: device.userId,
      name: device.name,
      publicKey: device.publicKey,
      mlkemPublicKey: device.mlkemPublicKey,
      approvalPending: true,
      createdAt: new Date(),
      lastSeen: new Date(),
    })
    // On conflict: update public keys, reset trusted to false and mark as pending approval
    // (device must go through approval flow again), and update lastSeen. This handles both
    // concurrent re-registration races and pre-encryption devices that were backfilled as
    // trusted without an envelope. Also clear the iroh P2P binding (node_id/node_id_attested_at)
    // so the old endpoint identity stops syncing while keys/trust reset — mirroring revokeDevice.
    .onConflictDoUpdate({
      target: devicesTable.id,
      set: {
        publicKey: device.publicKey,
        mlkemPublicKey: device.mlkemPublicKey,
        trusted: false,
        approvalPending: true,
        nodeId: null,
        nodeIdAttestedAt: null,
        lastSeen: new Date(),
      },
      setWhere: and(eq(devicesTable.userId, device.userId), isNull(devicesTable.revokedAt)),
    })
    .returning()
