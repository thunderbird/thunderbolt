/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The admin pass: a short-lived JWT the public server mints for a signed-in admin, and the only
 * session credential the admin server accepts. See "The admin server and the admin pass" in
 * `docs/internals/architecture/identity-and-access.md`.
 */

import type { Settings } from '@/config/settings'
import type { AdminPassResponse } from '@shared/admin-api'
import { errors, jwtVerify, SignJWT } from 'jose'
import { hkdfSync } from 'node:crypto'

export const adminPassAudience = 'thunderbolt-admin'

/** How long a pass lives. The live session and role checks on every request bound it further. */
export const adminPassTtlSecs = 5 * 60

/** Room for the public and admin servers' clocks to disagree; small next to the 5-minute life. */
const clockToleranceSecs = 30

/** Labels the derived key, so it never equals the Better Auth secret or any other key derived from it. */
const keyDerivationInfo = 'thunderbolt-admin-pass-v1'

type PassSettings = Pick<Settings, 'betterAuthSecret' | 'betterAuthUrl'>

type AdminPassClaims = { userId: string; sessionId: string }

/**
 * The HS256 key: HKDF-SHA256 of `BETTER_AUTH_SECRET`, so a pass and a Better Auth token never share
 * a key. No salt: the secret is already high-entropy, and the info label alone separates this key
 * (RFC 5869 §3.1). 32 bytes, the HS256 hash size.
 */
const passKey = (secret: string) => new Uint8Array(hkdfSync('sha256', secret, new Uint8Array(0), keyDerivationInfo, 32))

/** Sign a pass for one session of one user. */
export const signAdminPass = async (
  { userId, sessionId }: AdminPassClaims,
  settings: PassSettings,
): Promise<AdminPassResponse> => {
  const issuedAt = Math.floor(Date.now() / 1000)
  const expiresAt = issuedAt + adminPassTtlSecs
  const pass = await new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(settings.betterAuthUrl)
    .setAudience(adminPassAudience)
    .setSubject(userId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(passKey(settings.betterAuthSecret))
  // `expiresIn` lets a client reckon the expiry on its own clock, whatever that clock says.
  return { pass, expiresAt: new Date(expiresAt * 1000).toISOString(), expiresIn: adminPassTtlSecs }
}

/**
 * The claims of a pass this deployment signed, or null for anything else: another algorithm
 * (`none` included), another key, issuer or audience, an expired pass, or a malformed one.
 * Only says who the pass names; the caller checks that the session and the role still hold.
 */
export const verifyAdminPass = async (pass: string, settings: PassSettings): Promise<AdminPassClaims | null> => {
  try {
    const { payload } = await jwtVerify(pass, passKey(settings.betterAuthSecret), {
      algorithms: ['HS256'],
      issuer: settings.betterAuthUrl,
      audience: adminPassAudience,
      clockTolerance: clockToleranceSecs,
      requiredClaims: ['sub', 'sid', 'iat', 'exp'],
    })
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
      return null
    }
    return { userId: payload.sub, sessionId: payload.sid }
  } catch (error) {
    if (error instanceof errors.JOSEError) {
      return null
    }
    throw error
  }
}
