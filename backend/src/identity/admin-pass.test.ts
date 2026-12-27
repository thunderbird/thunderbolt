/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { base64url, generateKeyPair, SignJWT } from 'jose'
import { hkdfSync } from 'node:crypto'
import { adminPassAudience, adminPassTtlSecs, signAdminPass, verifyAdminPass } from './admin-pass'

const settings = { betterAuthSecret: 'better-auth-secret-12345678901234567890', betterAuthUrl: 'https://api.test' }
const claims = { userId: 'user-1', sessionId: 'session-1' }

/** The key `admin-pass.ts` derives, rebuilt here so a test can sign what the module would refuse. */
const derivedKey = (secret = settings.betterAuthSecret) =>
  new Uint8Array(hkdfSync('sha256', secret, new Uint8Array(0), 'thunderbolt-admin-pass-v1', 32))

const nowSecs = () => Math.floor(Date.now() / 1000)

/** A JWT with the pass's claims; each test changes one thing. */
const forge = ({
  alg = 'HS256',
  key = derivedKey(),
  issuer = settings.betterAuthUrl,
  audience = adminPassAudience,
  expiresAt = nowSecs() + adminPassTtlSecs,
  payload = { sid: claims.sessionId },
  subject = claims.userId,
}: {
  alg?: string
  key?: Uint8Array | CryptoKey
  issuer?: string
  audience?: string
  expiresAt?: number
  payload?: Record<string, unknown>
  /** Null leaves `sub` out. */
  subject?: string | null
} = {}) => {
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(expiresAt - adminPassTtlSecs)
    .setExpirationTime(expiresAt)
  return (subject === null ? jwt : jwt.setSubject(subject)).sign(key)
}

describe('the admin pass', () => {
  it('round-trips the user and session it was signed for', async () => {
    const { pass, expiresAt } = await signAdminPass(claims, settings)

    expect(await verifyAdminPass(pass, settings)).toEqual(claims)
    const lifetime = new Date(expiresAt).getTime() - Date.now()
    expect(lifetime).toBeGreaterThan((adminPassTtlSecs - 5) * 1000)
    expect(lifetime).toBeLessThanOrEqual(adminPassTtlSecs * 1000)
  })

  it('accepts a pass forged with the exact parameters, so the refusals below test one change each', async () => {
    expect(await verifyAdminPass(await forge(), settings)).toEqual(claims)
  })

  it("refuses alg 'none'", async () => {
    const [, payload] = (await forge()).split('.')
    const unsigned = `${base64url.encode(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${payload}.`

    expect(await verifyAdminPass(unsigned, settings)).toBeNull()
  })

  it('refuses another HMAC algorithm with the same key', async () => {
    expect(await verifyAdminPass(await forge({ alg: 'HS512' }), settings)).toBeNull()
    expect(await verifyAdminPass(await forge({ alg: 'HS384' }), settings)).toBeNull()
  })

  it('refuses an asymmetric algorithm', async () => {
    const { privateKey } = await generateKeyPair('ES256')
    expect(await verifyAdminPass(await forge({ alg: 'ES256', key: privateKey }), settings)).toBeNull()
  })

  it("refuses a pass from another deployment's secret", async () => {
    const other = { ...settings, betterAuthSecret: 'another-deployment-secret-0987654321' }
    const { pass } = await signAdminPass(claims, other)

    expect(await verifyAdminPass(pass, settings)).toBeNull()
    expect(await verifyAdminPass(await forge({ key: derivedKey(other.betterAuthSecret) }), settings)).toBeNull()
  })

  it('refuses a token signed with BETTER_AUTH_SECRET itself instead of the derived key', async () => {
    const raw = new TextEncoder().encode(settings.betterAuthSecret)
    expect(await verifyAdminPass(await forge({ key: raw }), settings)).toBeNull()
  })

  it('refuses a wrong audience or issuer', async () => {
    expect(await verifyAdminPass(await forge({ audience: 'thunderbolt' }), settings)).toBeNull()
    expect(await verifyAdminPass(await forge({ issuer: 'https://other.test' }), settings)).toBeNull()
  })

  it('refuses a pass expired past the 30 s clock tolerance, and allows one within it', async () => {
    expect(await verifyAdminPass(await forge({ expiresAt: nowSecs() - 31 }), settings)).toBeNull()
    expect(await verifyAdminPass(await forge({ expiresAt: nowSecs() - 20 }), settings)).toEqual(claims)
  })

  it('refuses a pass without a subject or session, or with a session that is not a string', async () => {
    expect(await verifyAdminPass(await forge({ subject: null }), settings)).toBeNull()
    expect(await verifyAdminPass(await forge({ payload: {} }), settings)).toBeNull()
    expect(await verifyAdminPass(await forge({ payload: { sid: 42 } }), settings)).toBeNull()
  })

  it('refuses a pass whose payload was changed after signing', async () => {
    const [header, , signature] = (await forge()).split('.')
    const payload = base64url.encode(
      JSON.stringify({
        sid: claims.sessionId,
        sub: 'someone-else',
        iss: settings.betterAuthUrl,
        aud: adminPassAudience,
        iat: nowSecs(),
        exp: nowSecs() + adminPassTtlSecs,
      }),
    )

    expect(await verifyAdminPass(`${header}.${payload}.${signature}`, settings)).toBeNull()
  })

  it('refuses garbage', async () => {
    expect(await verifyAdminPass('not-a-jwt', settings)).toBeNull()
    expect(await verifyAdminPass('', settings)).toBeNull()
  })
})
