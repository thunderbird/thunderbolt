/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/elysia-plugin'
import { createAuthMacro, resolveAuthSession } from '@/auth/elysia-plugin'
import { verifySignedBearerToken } from '@/auth/bearer-token'
import type { Settings } from '@/config/settings'
import {
  consumeChallengeNonce,
  countActiveDevices,
  deleteUser,
  revokeDevice,
  deleteEnvelope,
  revokeDeviceSessions,
  getActivePersistedSession,
  getDeviceById,
  getEncryptionMetadata,
  isCliDeviceId,
  isTrustedAppDevice,
  maxActiveDevicesPerUser,
  maxDeviceIdLength,
  upsertCliDevice,
  withUserDeviceRegistrationLock,
} from '@/dal'
import { user as userTable } from '@/db/auth-schema'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { cliRegistrationPendingDeviceId, linkCliSessionToDevice } from '@/dal/sessions'
import { resolveEmailLocale } from '@/emails/i18n'
import { verifyChallengeSignature } from '@/lib/canary'
import { securityNotifications, type SecurityNotifications } from '@/lib/security-notifications'
import type { StepUpAction } from '@/lib/step-up-otp'
import { hasAccess, isIdpManaged, isIdpManagedUser } from '@/identity/access'
import { lockAccessState } from '@/identity/lock-access-state'
import { insertAuditEvent } from '@/identity/audit/write'
import { safeErrorHandler } from '@/middleware/error-handling'
import { bindOperation, challengeOperations } from '@shared/e2ee-types'
import { sessionRejectedCode } from '@shared/session-rejected'
import { eq } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import { requireStepUpCode, sendStepUpCode } from './step-up'
import { consumeStepUpOtp } from '@/lib/step-up-otp'

/** Hardcoded at module scope so a client can never pick what its step-up code buys. */
const stepUpAction = 'account-deletion' satisfies StepUpAction

/**
 * Anonymous accounts carry a synthetic address (`<id>@anonymous.placeholder.invalid`), so no code can
 * reach their owner. Deletion is refused rather than left ungated; the UI only
 * offers it to real accounts, and an anonymous row is removed when its user
 * links a real account.
 */
const isAnonymousUser = (user: { isAnonymous?: boolean | null }): boolean => user.isAnonymous === true

const anonymousRefusal = {
  status: 403,
  body: { error: 'Anonymous accounts cannot be deleted', code: 'anonymous_account' },
} as const

// The IdP removes an account it manages; deleting it here would also drop the SCIM record the
// IdP reprovisions through.
const idpManagedRefusal = {
  status: 403,
  body: { error: 'Your organization manages this account', code: 'ACCOUNT_IDP_MANAGED' },
} as const

const unknownDeviceName = 'Unknown device'

/** The CLI routes' 401. Its code tells the CLI the stored session can't be used, so it asks the user to log in again. */
const sessionRejectedBody = { error: 'Unauthorized', code: sessionRejectedCode } as const

/** Elysia schema for the shared ChallengeProof request DTO. */
const proofSchema = t.Object({
  signature: t.String({ maxLength: 200 }),
  nonce: t.String({ maxLength: 128 }),
  operation: t.Union(challengeOperations.map((op) => t.Literal(op))),
  deviceId: t.String({ maxLength: maxDeviceIdLength }),
})

class SessionDeviceBindingConflictError extends Error {}
class PersistedSessionInvalidError extends Error {}

type AccountRouteDependencies = {
  linkCliSessionToDevice?: typeof linkCliSessionToDevice
  notifications?: SecurityNotifications
}

/** Extract and verify the raw Better Auth token from a signed Authorization bearer. */
const getRawSignedBearerToken = (authorization: string | null, secret: string): string | null => {
  if (!authorization?.startsWith('Bearer ')) {
    return null
  }
  const signedBearer = authorization.slice('Bearer '.length).trim()
  return signedBearer ? verifySignedBearerToken(signedBearer, secret) : null
}

/** Resolve a real, unexpired, non-anonymous session for the expected account. */
const getNonAnonymousPersistedSession = async (
  database: QueryableDatabase,
  rawToken: string,
  expectedUserId: string,
) => {
  const persistedSession = await getActivePersistedSession(database, rawToken)
  if (!persistedSession || persistedSession.userId !== expectedUserId) {
    return null
  }

  const persistedUsers = await database
    .select({ isAnonymous: userTable.isAnonymous })
    .from(userTable)
    .where(eq(userTable.id, persistedSession.userId))
    .limit(1)
  const persistedUser = persistedUsers[0] ?? null
  return persistedUser && !persistedUser.isAnonymous ? persistedSession : null
}

/** Account API routes. CLI routes verify signed persisted sessions directly. */
export const createAccountRoutes = (
  auth: Auth,
  settings: Settings,
  database: typeof DbType,
  {
    linkCliSessionToDevice: bindSessionToDevice = linkCliSessionToDevice,
    notifications = securityNotifications,
  }: AccountRouteDependencies = {},
) => {
  /**
   * Display-only name for the step-up email, read from the session's bound
   * device. Never from an `X-Device-Name` header: that is an unauthenticated
   * claim, and it would let a session-only attacker choose prose in the
   * owner's inbox.
   */
  const callerDeviceName = async (deviceId: string | null | undefined, userId: string): Promise<string> => {
    if (!deviceId) {
      return unknownDeviceName
    }
    const device = await getDeviceById(database, deviceId)
    if (!device || device.userId !== userId || device.revokedAt != null) {
      return unknownDeviceName
    }
    return device.name ?? unknownDeviceName
  }

  const { betterAuthSecret, cliDeviceRegistrationEnabled } = settings

  return new Elysia({ prefix: '/account' })
    .onError(safeErrorHandler)
    .use(createAuthMacro(auth))
    .put('/devices/cli', async ({ request, set }) => {
      if (!cliDeviceRegistrationEnabled) {
        set.status = 404
        return { error: 'Not Found' }
      }

      const authorization = request.headers.get('authorization')
      const rawToken = getRawSignedBearerToken(authorization, betterAuthSecret)
      if (!authorization || !rawToken) {
        set.status = 401
        return sessionRejectedBody
      }

      const initialSession = await getActivePersistedSession(database, rawToken)
      // This route reads the session row itself, so it skips the access check `getSession` runs.
      if (!initialSession || !(await hasAccess(auth, initialSession.userId))) {
        set.status = 401
        return sessionRejectedBody
      }

      const deviceId = request.headers.get('x-device-id')?.trim()
      if (!deviceId || !isCliDeviceId(deviceId)) {
        set.status = 400
        return { code: 'INVALID_DEVICE_ID' }
      }

      const deviceName = request.headers.get('x-device-name')?.trim()
      if (!deviceName || deviceName.length > 100) {
        set.status = 400
        return { code: 'INVALID_DEVICE_NAME' }
      }

      const appVersion = request.headers.get('x-app-version')?.trim()
      if (!appVersion || appVersion.length > 64) {
        set.status = 400
        return { code: 'INVALID_APP_VERSION' }
      }

      try {
        const result = await database.transaction((tx) =>
          withUserDeviceRegistrationLock(tx, initialSession.userId, async () => {
            const txDb = tx
            const userId = initialSession.userId

            const persistedSession = await getNonAnonymousPersistedSession(txDb, rawToken, initialSession.userId)
            if (!persistedSession) {
              return { ok: false as const, status: 401 as const, body: sessionRejectedBody }
            }

            if (
              persistedSession.deviceId !== null &&
              persistedSession.deviceId !== cliRegistrationPendingDeviceId &&
              persistedSession.deviceId !== deviceId
            ) {
              return {
                ok: false as const,
                status: 409 as const,
                body: { code: 'SESSION_DEVICE_MISMATCH' as const },
              }
            }

            const existingDevice = await getDeviceById(txDb, deviceId)
            if (existingDevice) {
              if (existingDevice.userId !== userId || existingDevice.deviceType !== 'cli') {
                return { ok: false as const, status: 409 as const, body: { code: 'DEVICE_ID_TAKEN' as const } }
              }
              if (existingDevice.revokedAt !== null) {
                return {
                  ok: false as const,
                  status: 403 as const,
                  body: { code: 'DEVICE_DISCONNECTED' as const },
                }
              }
              // Binding is not proof of key possession, so a first bind to a keyed row must open its sealed nonce.
              if (persistedSession.deviceId !== deviceId && existingDevice.publicKey) {
                const nonce = request.headers.get('x-device-bind-nonce')?.trim()
                const consumed = nonce ? await consumeChallengeNonce(txDb, nonce) : null
                if (
                  !consumed ||
                  consumed.userId !== userId ||
                  consumed.operation !== bindOperation ||
                  consumed.deviceId !== deviceId
                ) {
                  return {
                    ok: false as const,
                    status: 409 as const,
                    body: { code: 'DEVICE_KEY_PROOF_REQUIRED' as const },
                  }
                }
              }
            } else {
              const activeDeviceCount = await countActiveDevices(txDb, userId)
              if (activeDeviceCount >= maxActiveDevicesPerUser) {
                return {
                  ok: false as const,
                  status: 422 as const,
                  body: { code: 'DEVICE_LIMIT_REACHED' as const },
                }
              }
            }

            const now = new Date()
            const upserted = await upsertCliDevice(txDb, {
              id: deviceId,
              userId,
              name: deviceName,
              createdAt: now,
              lastSeen: now,
              appVersion,
            })
            if (upserted.length === 0) {
              const collision = await getDeviceById(txDb, deviceId)
              if (collision?.userId === userId && collision.deviceType === 'cli' && collision.revokedAt !== null) {
                return {
                  ok: false as const,
                  status: 403 as const,
                  body: { code: 'DEVICE_DISCONNECTED' as const },
                }
              }
              return { ok: false as const, status: 409 as const, body: { code: 'DEVICE_ID_TAKEN' as const } }
            }

            const binding = await bindSessionToDevice(txDb, persistedSession.id, deviceId, userId)
            if (binding.status === 'conflict') {
              throw new SessionDeviceBindingConflictError()
            }
            if (binding.status === 'invalid-session') {
              throw new PersistedSessionInvalidError()
            }

            return { ok: true as const }
          }),
        )

        if (!result.ok) {
          set.status = result.status
          return result.body
        }
      } catch (error) {
        if (error instanceof SessionDeviceBindingConflictError) {
          set.status = 409
          return { code: 'SESSION_DEVICE_MISMATCH' }
        }
        if (error instanceof PersistedSessionInvalidError) {
          set.status = 401
          return sessionRejectedBody
        }
        throw error
      }

      // Registering counts as use, so Better Auth extends the session. Only the bearer is passed, so a stray x-api-key
      // or cookie can't change which session it reads.
      await resolveAuthSession(auth, new Headers({ authorization }))

      return { deviceId, state: 'registered' as const }
    })
    .post('/devices/cli/logout', async ({ request, set }) => {
      const rawToken = getRawSignedBearerToken(request.headers.get('authorization'), betterAuthSecret)
      if (!rawToken) {
        set.status = 401
        return sessionRejectedBody
      }

      const initialSession = await getActivePersistedSession(database, rawToken)
      if (!initialSession) {
        set.status = 401
        return sessionRejectedBody
      }

      const result = await database.transaction((tx) =>
        withUserDeviceRegistrationLock(tx, initialSession.userId, async () => {
          const txDb = tx
          const userId = initialSession.userId

          const persistedSession = await getNonAnonymousPersistedSession(txDb, rawToken, initialSession.userId)
          if (!persistedSession) {
            return { ok: false as const, status: 401 as const, body: sessionRejectedBody }
          }

          if (!persistedSession.deviceId) {
            return { ok: false as const, status: 409 as const, body: { code: 'CLI_DEVICE_NOT_BOUND' as const } }
          }

          const device = await getDeviceById(txDb, persistedSession.deviceId)
          if (!device || device.userId !== userId || device.deviceType !== 'cli') {
            return { ok: false as const, status: 409 as const, body: { code: 'CLI_DEVICE_NOT_BOUND' as const } }
          }

          await revokeDevice(txDb, persistedSession.deviceId, userId)
          await revokeDeviceSessions(txDb, persistedSession.deviceId, userId)
          await insertAuditEvent(txDb, {
            action: 'auth.sign_out',
            outcome: 'success',
            actor: { type: 'user', id: userId },
            target: { type: 'device', id: persistedSession.deviceId },
          })
          return { ok: true as const }
        }),
      )

      if (!result.ok) {
        set.status = result.status
        return result.body
      }

      set.status = 204
    })
    .post(
      '/devices/:id/revoke',
      async ({ params, body, request, set, user: sessionUser, session }) => {
        const userId = sessionUser!.id

        const callerDeviceId = request.headers.get('x-device-id')?.trim()
        if (!callerDeviceId) {
          set.status = 400
          return { error: 'X-Device-ID header is required' }
        }
        // THU-873: pin the caller to the device its session is bound to. The
        // 'revoke' proof below only shows ACCOUNT key possession, which a
        // revoked device retains — so without this, a surviving unlinked
        // session could revoke a sibling while naming it as the caller.
        if (!session.deviceId || session.deviceId !== callerDeviceId) {
          set.status = 403
          return { error: 'X-Device-ID does not match the authenticated device' }
        }

        // If E2EE is active (encryption metadata exists), require a 'revoke'
        // challenge signature. Checks `metadata` (not the signing key) for
        // fail-closed behavior: a pre-flip v1 account (NULL signing key) fails
        // verification closed and must upgrade before it can revoke. The
        // client-side double-rotation (revoke access + rotate AK/DEK) runs the
        // /rotate call separately; both take the same advisory lock below so they
        // cannot interleave.
        const metadata = await getEncryptionMetadata(database, userId)
        if (metadata) {
          if (!body.proof) {
            set.status = 403
            return { error: 'Challenge proof required for device revocation' }
          }
          if (!(await verifyChallengeSignature(database, userId, body.proof, 'revoke', callerDeviceId))) {
            set.status = 403
            return { error: 'Invalid challenge proof' }
          }

          // Caller must be a trusted normal device (defense-in-depth)
          const callerDevice = await getDeviceById(database, callerDeviceId)
          if (
            !isTrustedAppDevice(callerDevice, userId) ||
            callerDevice.deviceType !== 'normal' ||
            callerDevice.revokedAt !== null
          ) {
            set.status = 403
            return { error: 'Only trusted devices can revoke devices' }
          }
        }

        // Same per-user lock as /rotate and /upgrade so the double-rotation
        // (revoke → rotate) can't race an in-flight rotation.
        await database.transaction((tx) =>
          withUserDeviceRegistrationLock(tx, userId, async () => {
            await deleteEnvelope(tx, params.id, userId)
            const rows = await revokeDevice(tx, params.id, userId)

            if (rows.length > 0) {
              await revokeDeviceSessions(tx, params.id, userId)
              await insertAuditEvent(tx, {
                action: 'auth.session_revoked',
                outcome: 'success',
                actor: { type: 'user', id: userId },
                target: { type: 'device', id: params.id },
              })
            }
          }),
        )
        set.status = 204
      },
      {
        auth: true,
        body: t.Object({
          proof: t.Optional(proofSchema),
        }),
      },
    )
    .post(
      '/deletion/step-up/request',
      async ({ request, set, user, session }) => {
        if (isAnonymousUser(user)) {
          set.status = anonymousRefusal.status
          return anonymousRefusal.body
        }
        if (await isIdpManagedUser(auth, user.id)) {
          set.status = idpManagedRefusal.status
          return idpManagedRefusal.body
        }
        // Session-gated only. Trust is NOT required: `trusted` is granted when an
        // encryption envelope is stored, so an account that never set up E2EE has
        // no trusted device and would be unable to delete itself.
        const cooldown = await sendStepUpCode(database, notifications, stepUpAction, {
          email: user.email,
          deviceName: await callerDeviceName(session.deviceId, user.id),
          locale: resolveEmailLocale(request.headers.get('X-App-Language')),
        })
        if (cooldown) {
          set.status = cooldown.status
          return cooldown.body
        }
        return { ok: true as const }
      },
      { auth: true },
    )
    .delete(
      '/',
      async ({ body, set, user }) => {
        if (isAnonymousUser(user)) {
          set.status = anonymousRefusal.status
          return anonymousRefusal.body
        }
        const refusal = await database.transaction(async (tx) => {
          // Locked so a SCIM link or provision either commits first and refuses this, or waits
          // and finds the account gone.
          const locked = await lockAccessState(tx, user.id)
          if (locked && isIdpManaged(locked.state)) {
            return idpManagedRefusal
          }
          const refusal = await requireStepUpCode(tx, stepUpAction, user.email, body?.stepUpOtp)
          if (refusal) {
            return refusal
          }
          // The account and its single-use authorization commit together.
          await deleteUser(tx, user.id)
          await consumeStepUpOtp(tx, stepUpAction, user.email)
          await insertAuditEvent(tx, {
            action: 'account.deleted',
            outcome: 'success',
            actor: { type: 'user', id: user.id },
            target: { type: 'user', id: user.id },
          })
          return null
        })
        if (refusal) {
          set.status = refusal.status
          return refusal.body
        }

        set.status = 204
      },
      {
        auth: true,
        // Optional so a bodyless DELETE still reaches the handler and gets the
        // 403 it deserves; a required object would 422 before it runs.
        body: t.Optional(t.Object({ stepUpOtp: t.Optional(t.String({ minLength: 1, maxLength: 64 })) })),
      },
    )
}
