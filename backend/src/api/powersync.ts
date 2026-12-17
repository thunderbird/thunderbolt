/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getCloudHistory } from '@/dal/cloud-history'
import { readStoragePolicy } from '@/identity/storage-policy'
import type { Auth } from '@/auth/elysia-plugin'
import type { Settings } from '@/config/settings'
import { isRequestOriginAllowed } from '@/config/settings'
import {
  applyOperation,
  cliDeviceIdPrefix,
  getActivePersistedSession,
  getDeviceById,
  getEncryptionMetadata,
  getUserById,
  touchDevice,
} from '@/dal'
import { findPlaintextViolation } from '@/lib/encrypted-payload'
import type { db as DbType } from '@/db/client'
import { verifySignedBearerToken } from '@/auth/bearer-token'
import type { User } from '@shared/types/auth'
import { hasAccess } from '@/identity/access'
import { safeErrorHandler } from '@/middleware/error-handling'
import { jwt } from '@elysiajs/jwt'
import { Elysia, t } from 'elysia'

type DeviceValidationResult =
  | { ok: true }
  | { ok: false; status: 400; body: { code: 'DEVICE_ID_REQUIRED' } }
  | { ok: false; status: 403; body: { code: 'DEVICE_DISCONNECTED' | 'DEVICE_NOT_TRUSTED' | 'DEVICE_NOT_BOUND' } }
  | { ok: false; status: 409; body: { code: 'DEVICE_ID_TAKEN' } }

type IssuePowerSyncTokenResult =
  | { ok: false; status: 409; body: { code: 'CLOUD_STORAGE_REQUIRED' } }
  | { ok: true; token: string; expiresAt: string; powerSyncUrl: string }
  | { ok: false; status: 400; body: { code: 'DEVICE_ID_REQUIRED' } }
  | { ok: false; status: 403; body: { code: 'DEVICE_DISCONNECTED' | 'DEVICE_NOT_TRUSTED' | 'DEVICE_NOT_BOUND' } }
  | { ok: false; status: 409; body: { code: 'DEVICE_ID_TAKEN' } }

/**
 * Validates that the device belongs to the user, is not revoked, and is trusted.
 * The device must already exist (registered via the envelope/trust flow) — a device
 * that doesn't exist yet is always rejected.
 *
 * THU-873: `X-Device-ID` is client-set, so it must match `boundDeviceId` — the
 * device this session proved possession of. Without that, a session could name
 * any trusted sibling and keep syncing, which is how a revoked device with a
 * surviving unlinked session retained read access to the stream.
 *
 * `DEVICE_NOT_BOUND` is deliberately its own code: the client maps it to NO
 * credentials-invalid reason, so an unbound session defers sync and retries once
 * the bind handshake completes, instead of tripping the revoked-device reset.
 */
const validateDeviceForSync = async (
  userId: string,
  request: Request,
  database: typeof DbType,
  boundDeviceId: string | null,
): Promise<DeviceValidationResult> => {
  const deviceId = request.headers.get('x-device-id')?.trim()
  if (!deviceId) {
    return { ok: false, status: 400, body: { code: 'DEVICE_ID_REQUIRED' } }
  }
  if (!boundDeviceId || boundDeviceId !== deviceId) {
    return { ok: false, status: 403, body: { code: 'DEVICE_NOT_BOUND' } }
  }

  if (deviceId.startsWith(cliDeviceIdPrefix)) {
    return { ok: false, status: 403, body: { code: 'DEVICE_NOT_TRUSTED' } }
  }

  const deviceRow = await getDeviceById(database, deviceId)

  if (!deviceRow) {
    return { ok: false, status: 403, body: { code: 'DEVICE_NOT_TRUSTED' } }
  }

  if (deviceRow.userId !== userId) {
    return { ok: false, status: 409, body: { code: 'DEVICE_ID_TAKEN' } }
  }
  if (deviceRow.revokedAt != null) {
    return { ok: false, status: 403, body: { code: 'DEVICE_DISCONNECTED' } }
  }
  if (!deviceRow.trusted) {
    return { ok: false, status: 403, body: { code: 'DEVICE_NOT_TRUSTED' } }
  }

  return { ok: true }
}

/**
 * Shared logic for issuing a PowerSync JWT: device revocation check, JWT signing, `touchDevice`.
 * Used by both session-based and bearer-only token paths.
 * Requires x-device-id so revocation can always be enforced; a revoked device cannot bypass by omitting it.
 *
 * The JWT carries a `device_id` claim so the token's blast radius is device-scoped. It is trustworthy
 * because `validateDeviceForSync` has already pinned x-device-id to the session's bound device
 * (THU-873), so the value is server-asserted, not client-asserted.
 */
const issuePowerSyncToken = async (
  userId: string,
  request: Request,
  powersyncJwt: {
    sign: (payload: { sub: string; user_id: string; device_id: string; cloud_storage?: string }) => Promise<string>
  },
  settings: Settings,
  database: typeof DbType,
  boundDeviceId: string | null,
): Promise<IssuePowerSyncTokenResult> => {
  const validation = await validateDeviceForSync(userId, request, database, boundDeviceId)
  if (!validation.ok) {
    return validation
  }

  const deviceId = request.headers.get('x-device-id')!.trim()
  const rawDeviceName = request.headers.get('x-device-name')?.trim()
  const deviceName =
    rawDeviceName && rawDeviceName.length > 0 && rawDeviceName.length <= 100 ? rawDeviceName : 'Unknown device'
  const rawAppVersion = request.headers.get('x-app-version')?.trim()
  // Cap to a sane length so a malformed/oversized header never bloats the row.
  // 64 leaves headroom for full semver with prerelease + build metadata
  // (e.g. `1.234.567-rc.1+build.2024.01.01`).
  const appVersion = rawAppVersion && rawAppVersion.length > 0 && rawAppVersion.length <= 64 ? rawAppVersion : undefined

  await touchDevice(database, { id: deviceId, userId, name: deviceName, ...(appVersion ? { appVersion } : {}) })

  // A client already running in memory stays there until reload. Never hand a persistent
  // client a partial replica: the next checkpoint could evict its existing history.
  const memory = new URL(request.url).searchParams.get('storage') === 'memory'
  if (!memory && (await readStoragePolicy(database)).cloudStorage) {
    return { ok: false, status: 409, body: { code: 'CLOUD_STORAGE_REQUIRED' } }
  }
  const token = await powersyncJwt.sign({
    sub: userId,
    user_id: userId,
    device_id: deviceId,
    ...(memory ? { cloud_storage: 'memory' } : {}),
  })
  const expiresAt = new Date(Date.now() + settings.powersyncTokenExpirySeconds * 1000).toISOString()

  return { ok: true, token, expiresAt, powerSyncUrl: settings.powersyncUrl }
}

/**
 * PowerSync API routes for JWT token generation and data sync.
 *
 * GET /token: Issues a PowerSync JWT so the client can connect. Two auth paths:
 * - Session (cookie/header): user from derive; we check device revoked, upsert device, then issue token.
 * - Bearer token only (credential refresh): resolve session -> user; 410 if user deleted, else issue new JWT and return 200.
 * Requires x-device-id so revocation is always enforced (revoked device cannot bypass by omitting it).
 * Status codes: 400 = x-device-id missing/empty; 410 = account deleted; 403 = device revoked (client should reset); 401 = no/invalid Bearer token.
 *
 * PUT /upload: Applies batched CRUD from PowerSync; requires authenticated user.
 *
 * Returns an empty Elysia instance if PowerSync is not configured.
 */
export const createPowerSyncRoutes = (auth: Auth, settings: Settings, database: typeof DbType) => {
  if (!settings.powersyncJwtSecret) {
    console.warn('PowerSync is not configured, skipping PowerSync routes')
    return new Elysia({ prefix: '/powersync' })
  }

  return new Elysia({ prefix: '/powersync' })
    .onError(safeErrorHandler)
    .use(
      jwt({
        name: 'powersyncJwt',
        secret: settings.powersyncJwtSecret,
        exp: `${settings.powersyncTokenExpirySeconds}s`,
        aud: 'powersync',
        kid: settings.powersyncJwtKid,
      }),
    )
    .derive(async ({ request }) => {
      const session = await auth.api.getSession({ headers: request.headers })
      // Better Auth populates session.user with `additionalFields` (including `isAnonymous`),
      // so `user.isAnonymous` is available here without an extra DB lookup.
      const sessionUser = session?.user as User | undefined
      // `session.deviceId` is the server-set device binding (THU-873) — the only
      // trustworthy answer to "which device is asking".
      const boundDeviceId = (session?.session as { deviceId?: string | null } | undefined)?.deviceId ?? null
      return { user: sessionUser ?? null, boundDeviceId }
    })
    .get('/token', async ({ powersyncJwt, request, set, user, boundDeviceId }) => {
      if (!isRequestOriginAllowed(request, settings)) {
        set.status = 403
        return { error: 'Forbidden', code: 'ORIGIN_NOT_ALLOWED' }
      }

      if (!settings.powersyncUrl || !settings.powersyncJwtSecret) {
        set.status = 503
        return { error: 'PowerSync is not configured' }
      }

      // Path 1: Authenticated via session. Issue PowerSync JWT; check device revoked, then upsert device.
      if (user) {
        if (user.isAnonymous) {
          set.status = 403
          return { error: 'Forbidden', code: 'ANONYMOUS_SYNC_FORBIDDEN' }
        }

        const result = await issuePowerSyncToken(user.id, request, powersyncJwt, settings, database, boundDeviceId)
        if (!result.ok) {
          set.status = result.status
          return result.body
        }
        return { token: result.token, expiresAt: result.expiresAt, powerSyncUrl: result.powerSyncUrl }
      }

      // Path 2: No session; Bearer token only. Resolve session -> user; 410 if user deleted (e.g. account deleted elsewhere).
      // The bearer plugin requires signed tokens (requireSignature: true), so we must verify
      // the signature here too — otherwise an attacker with a raw session token can bypass
      // signature verification by hitting Path 2 directly.
      const authHeader = request.headers.get('authorization')
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null
      if (!bearerToken) {
        set.status = 401
        return { error: 'Unauthorized' }
      }

      const rawToken = verifySignedBearerToken(bearerToken, settings.betterAuthSecret)
      if (!rawToken) {
        set.status = 401
        return { error: 'Unauthorized' }
      }

      const sessionRow = await getActivePersistedSession(database, rawToken)
      if (!sessionRow) {
        set.status = 401
        return { error: 'Unauthorized' }
      }

      const userRow = await getUserById(database, sessionRow.userId)
      if (!userRow) {
        set.status = 410
        return { code: 'ACCOUNT_DELETED' }
      }

      // Token refresh: valid Bearer + user exists -> issue new PowerSync JWT (same as Path 1).
      if (userRow.isAnonymous) {
        set.status = 403
        return { error: 'Forbidden', code: 'ANONYMOUS_SYNC_FORBIDDEN' }
      }

      // This path reads the session row itself, so it skips the access check `getSession` runs.
      // A 401 makes the client treat the session as over, as Path 1 does for the same member.
      if (!(await hasAccess(auth, userRow.id))) {
        set.status = 401
        return { error: 'Unauthorized' }
      }

      const userId = sessionRow.userId
      const result = await issuePowerSyncToken(userId, request, powersyncJwt, settings, database, sessionRow.deviceId)
      if (!result.ok) {
        set.status = result.status
        return result.body
      }
      return { token: result.token, expiresAt: result.expiresAt, powerSyncUrl: result.powerSyncUrl }
    })
    .get(
      '/history',
      async ({ user, request, boundDeviceId, status, query, set }) => {
        if (!isRequestOriginAllowed(request, settings)) {
          return status(403, { code: 'ORIGIN_NOT_ALLOWED' })
        }
        if (!user || user.isAnonymous) {
          return status(401, { error: 'Sign in required' })
        }
        const validation = await validateDeviceForSync(user.id, request, database, boundDeviceId)
        if (!validation.ok) {
          return status(validation.status, validation.body)
        }
        set.headers['Cache-Control'] = 'private, no-store'
        return getCloudHistory(database, user.id, query.page)
      },
      { query: t.Object({ page: t.Integer({ minimum: 0, maximum: 10000000 }) }) },
    )
    .put(
      '/upload',
      async ({ body, request, set, user, boundDeviceId }) => {
        if (!isRequestOriginAllowed(request, settings)) {
          set.status = 403
          return { error: 'Forbidden', code: 'ORIGIN_NOT_ALLOWED' }
        }

        // Requires authenticated user; applies batched CRUD from PowerSync.
        if (!user) {
          set.status = 401
          return { error: 'Unauthorized' }
        }

        if (user.isAnonymous) {
          set.status = 403
          return { error: 'Forbidden', code: 'ANONYMOUS_SYNC_FORBIDDEN' }
        }

        const validation = await validateDeviceForSync(user.id, request, database, boundDeviceId)
        if (!validation.ok) {
          set.status = validation.status
          return validation.body
        }

        const operations = body.operations

        // Defence in depth for the v2 keyring invariant: once an account is
        // migrated, every write to an encrypted column must be v2 ciphertext.
        // The client enforces this already, but plaintext committed here cannot
        // be un-leaked — so reject the batch rather than trust the client.
        //
        // A rejected batch is retried, so nothing is lost — but it is NOT
        // self-announcing. PowerSync holds the stream open and retries forever,
        // so a client that can never produce v2 ciphertext (a below-min build
        // against an account another device already flipped) wedges silently
        // with its own UI still reporting itself synced. That failure mode is
        // what `MIN_APP_VERSION` exists to pre-empt, and why the gate has to be
        // live before any v2 client can reach a user — see the cutover runbook
        // in docs/internals/architecture/e2e-encryption.md.
        const encryptionMetadata = await getEncryptionMetadata(database, user.id)
        if (encryptionMetadata?.schemeVersion === 2) {
          const violation = findPlaintextViolation(operations)
          if (violation) {
            set.status = 400
            return {
              error: 'Encrypted column carried a non-encrypted value',
              code: 'PLAINTEXT_UPLOAD_REJECTED',
              table: violation.table,
              id: violation.id,
              column: violation.column,
            }
          }
        }

        // Process operations sequentially to maintain order.
        // If any operation fails, return 4xx so the client does not call transaction.complete()
        // and PowerSync will retry the batch.
        for (const op of operations) {
          const ok = await applyOperation(database, op, user.id)
          if (!ok) {
            set.status = 400
            return {
              error: 'Upload operation failed',
              code: 'UPLOAD_OPERATION_FAILED',
              table: op.type,
              id: op.id,
              op: op.op,
            }
          }
        }

        return { success: true }
      },
      {
        body: t.Object({
          operations: t.Array(
            t.Object({
              op: t.Union([t.Literal('PUT'), t.Literal('PATCH'), t.Literal('DELETE')]),
              type: t.String(),
              id: t.String(),
              data: t.Optional(t.Record(t.String(), t.Unknown())),
              // Create-only PUT — see `PowerSyncOperation.ifAbsent` in dal/powersync.ts.
              // Optional so a client older than this field keeps uploading unchanged.
              ifAbsent: t.Optional(t.Boolean()),
              // Migration-only link precondition; deliberate model edits omit it.
              ifProviderConnectionUnset: t.Optional(t.Object({ provider: t.String() })),
            }),
          ),
        }),
      },
    )
}
