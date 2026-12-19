/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as settingsModule from '@/config/settings'
import { createTestSettings } from '@/test-utils/settings'

import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose'
import { getSharedIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { account, session as sessionTable, user } from '@/db/auth-schema'
import { createSessionCookie } from '@/test-utils/session-cookie'
import {
  auditEvent,
  identityConnection,
  linkReview,
  memberRoleGrant,
  membershipSource,
  orgMembership,
  orgDomain,
  scimSubject,
  scimUser,
  ssoProvider,
} from '@/db/schema'
import { sso } from '@better-auth/sso'
import { createSsoConnection, ensureEnvSsoConnection, envSsoConnectionId } from '@/identity/sso-connections'
import { grantTestAdmin } from '@/test-utils/identity'
import { createScimConnection } from '@/identity/scim/connections'
import { createBetterAuthPlugin } from '@/auth/elysia-plugin'
import { createSsoDesktopCallbackRoutes, desktopCallbackPath } from '@/auth/sso-desktop-callback'
import { linkSessionToDevice } from '@/dal/sessions'
import { createScimClient, keycloakUser, type ScimClient } from '@/test-utils/scim'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { approveLinkReview } from '@/identity/link-reviews'
import { isSealed, openSecret } from '@/lib/secret-box'

const oidcIssuerUrl = 'https://oidc.test'

/** Issuer of a second connection, created as an admin would, next to the env one. */
const secondIssuerUrl = 'https://keycloak.test'

/** Issuer of a provider row left in `sso_provider` by an earlier self-registration. */
const storedIssuerUrl = 'https://stored-idp.test'

/**
 * Issuer carrying a path, the shape Authentik and similar providers publish. A
 * double slash only survives to the wire when the issuer has a path — `betterFetch`
 * collapses one that sits directly after the host — so the trailing-slash test below
 * is only meaningful against an issuer like this one.
 */
const oidcPathIssuerUrl = `${oidcIssuerUrl}/application/o/thunderbolt`

const discoveryDocumentFor = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/jwks`,
})

/** Discovery URLs the stub was asked for, so tests can assert how one was derived. */
const requestedDiscoveryUrls: string[] = []

const oidcDiscoveryFetchImpl = async (input: RequestInfo | URL) => {
  const url = input instanceof Request ? input.url : input.toString()
  requestedDiscoveryUrls.push(url)
  const issuer = [oidcIssuerUrl, oidcPathIssuerUrl].find(
    (candidate) => url === `${candidate}/.well-known/openid-configuration`,
  )
  if (!issuer) {
    throw new Error(`Unexpected OIDC request: ${url}`)
  }
  return Response.json(discoveryDocumentFor(issuer))
}
const oidcDiscoveryFetch = Object.assign(oidcDiscoveryFetchImpl, { preconnect: () => {} }) as unknown as typeof fetch

/** Base settings for OIDC tests — issuer URL is overridden per-suite */
const baseSettings = createTestSettings({
  logLevel: 'ERROR',
  posthogHost: '',
  authMode: 'oidc',
  oidcClientId: 'thunderbolt-app',
  oidcClientSecret: 'thunderbolt-dev-secret',
})

const storedProviderId = 'stored-idp'
const storedOidcConfig = JSON.stringify({
  issuer: storedIssuerUrl,
  clientId: baseSettings.oidcClientId,
  clientSecret: 'stored-secret',
  pkce: true,
})

/** Seed the kind of row `/sso/register` wrote while it was open to any signed-in user. */
const insertStoredProvider = (database: IsolatedTestDb['db'], userId: string | null = null) =>
  database.insert(ssoProvider).values({
    id: crypto.randomUUID(),
    providerId: storedProviderId,
    issuer: storedIssuerUrl,
    domain: 'stored-idp.test',
    userId,
    oidcConfig: storedOidcConfig,
  })

/** Save and restore globalThis.fetch + process.env.TRUSTED_ORIGINS around a test body. */
const withOidcFetch = async <T>(fn: () => Promise<T>, idpFetch: typeof fetch = oidcDiscoveryFetch) => {
  const savedFetch = globalThis.fetch
  const savedOrigins = process.env.TRUSTED_ORIGINS
  globalThis.fetch = idpFetch
  // Trusting both IdPs skips Better Auth's DNS check, which would otherwise resolve them for real.
  process.env.TRUSTED_ORIGINS = `http://localhost:1420,${oidcIssuerUrl},${secondIssuerUrl},${storedIssuerUrl}`
  requestedDiscoveryUrls.length = 0

  try {
    return await fn()
  } finally {
    globalThis.fetch = savedFetch
    // Assigning undefined would store the string "undefined" on newer Bun.
    if (savedOrigins === undefined) {
      delete process.env.TRUSTED_ORIGINS
    } else {
      process.env.TRUSTED_ORIGINS = savedOrigins
    }
  }
}

describe('OIDC Integration', () => {
  let db: IsolatedTestDb['db']
  let getSettingsSpy: ReturnType<typeof spyOn>

  // SSO mode runs Better Auth in native transactions, which commit through the shared
  // BEGIN/ROLLBACK harness, so this suite uses the isolated instance and unique rows.
  beforeAll(async () => {
    db = (await getSharedIsolatedTestDb()).db
  }, 60_000)

  // A claimed domain refuses email-code sign-in, so a test's claim must not outlive it.
  afterEach(async () => {
    getSettingsSpy?.mockRestore()
    await db.delete(orgDomain)
  })

  /** Write the env provider and its connection, as boot does: SSO sign-in finds providers only through one. */
  const seedEnvConnection = () => ensureEnvSsoConnection(db, settingsModule.getSettings())

  /** Sign a fresh verified user in by email code; returns them with their session cookie. */
  const signInByEmailCode = async (auth: Parameters<typeof createSessionCookie>[0]) => {
    const cookie = await createSessionCookie(auth, db)
    const session = await auth.api.getSession({ headers: new Headers({ Cookie: cookie }) })
    return { cookie, user: session!.user }
  }

  /** Verify the email's domain and claim it for a connection, so that connection's IdP may link its users. */
  const claimEmailDomain = async (email: string, connectionId = envSsoConnectionId) =>
    db
      .insert(orgDomain)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        domain: email.split('@')[1],
        verificationToken: crypto.randomUUID(),
        verifiedAt: new Date(),
        claimedByConnectionId: connectionId,
      })
      .onConflictDoUpdate({
        target: [orgDomain.orgId, orgDomain.domain],
        set: { verifiedAt: new Date(), claimedByConnectionId: connectionId },
      })

  describe('OIDC sign-in endpoint', () => {
    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: oidcIssuerUrl,
      })
      await seedEnvConnection()
    })

    it('should return a redirect URL pointing to the OIDC provider', async () => {
      await withOidcFetch(async () => {
        const { createAuth } = await import('./auth')
        const auth = createAuth(db)
        const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)

        const res = await app.handle(
          new Request('http://localhost/v1/api/auth/sign-in/sso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId: 'sso',
              callbackURL: 'http://localhost:1420/',
            }),
          }),
        )

        expect(res.ok).toBe(true)

        const body = await res.json()
        expect(body.url).toContain(oidcIssuerUrl)
        expect(body.url).toContain('response_type=code')
        expect(body.url).toContain('client_id=thunderbolt-app')
      })
    })

    it('should include PKCE code_challenge in the redirect URL', async () => {
      await withOidcFetch(async () => {
        const { createAuth } = await import('./auth')
        const auth = createAuth(db)
        const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)

        const res = await app.handle(
          new Request('http://localhost/v1/api/auth/sign-in/sso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId: 'sso',
              callbackURL: 'http://localhost:1420/',
            }),
          }),
        )

        expect(res.ok).toBe(true)

        const body = await res.json()
        expect(body.url).toContain('code_challenge=')
        expect(body.url).toContain('code_challenge_method=S256')
      })
    })

    it('should include openid, profile, and email scopes', async () => {
      await withOidcFetch(async () => {
        const { createAuth } = await import('./auth')
        const auth = createAuth(db)
        const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)

        const res = await app.handle(
          new Request('http://localhost/v1/api/auth/sign-in/sso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId: 'sso',
              callbackURL: 'http://localhost:1420/',
            }),
          }),
        )

        expect(res.ok).toBe(true)

        const body = await res.json()
        const url = new URL(body.url)
        const scope = url.searchParams.get('scope') ?? ''
        expect(scope).toContain('openid')
        expect(scope).toContain('profile')
        expect(scope).toContain('email')
      })
    })
  })

  // Several providers (Authentik among them) publish an issuer URL ending in `/`.
  // OIDC Discovery requires stripping it before appending the well-known path;
  // concatenating produced a double slash and a 404.
  describe('issuer with a trailing slash', () => {
    // Such a provider publishes the slash in its discovery document too, and Better Auth requires the
    // discovered issuer to match the configured one exactly.
    const trailingSlashIdpFetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        requestedDiscoveryUrls.push(url)
        if (url !== `${oidcPathIssuerUrl}/.well-known/openid-configuration`) {
          throw new Error(`Unexpected OIDC request: ${url}`)
        }
        return Response.json({ ...discoveryDocumentFor(oidcPathIssuerUrl), issuer: `${oidcPathIssuerUrl}/` })
      },
      { preconnect: () => {} },
    ) as unknown as typeof fetch

    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: `${oidcPathIssuerUrl}/`,
      })
      await seedEnvConnection()
    })

    it('should derive a single-slash discovery URL and still sign in', async () => {
      await withOidcFetch(async () => {
        const { createAuth } = await import('./auth')
        const auth = createAuth(db)
        const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)

        const res = await app.handle(
          new Request('http://localhost/v1/api/auth/sign-in/sso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId: 'sso',
              callbackURL: 'http://localhost:1420/',
            }),
          }),
        )

        expect(requestedDiscoveryUrls).toEqual([`${oidcPathIssuerUrl}/.well-known/openid-configuration`])
        expect(res.ok).toBe(true)
      }, trailingSlashIdpFetch)
    })
  })

  describe('linking an SSO sign-in to an existing account', () => {
    const callbackURL = 'http://localhost:1420/'
    let signingKey: CryptoKey
    let publicJwk: JWK

    beforeAll(async () => {
      const keyPair = await generateKeyPair('RS256', { extractable: true })
      signingKey = keyPair.privateKey
      publicJwk = { ...(await exportJWK(keyPair.publicKey)), alg: 'RS256' }
    })

    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: oidcIssuerUrl,
      })
      await seedEnvConnection()
    })

    /**
     * Complete an OIDC sign-in in which the IdP vouches for `email` with a signed id_token carrying
     * `claims`. Returns the final status, where the callback redirects and whose session it set.
     */
    const signInThroughIdp = async (
      email: string,
      options: {
        providerId?: string
        issuer?: string
        claims?: { email_verified?: boolean | string }
        subject?: string
      } = {},
    ) => {
      const {
        providerId = 'sso',
        issuer = oidcIssuerUrl,
        claims = { email_verified: true },
        subject = crypto.randomUUID(),
      } = options
      const idToken = await new SignJWT({ email, name: 'SSO User', ...claims })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer(issuer)
        .setAudience(baseSettings.oidcClientId)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(signingKey)
      const discovery = discoveryDocumentFor(issuer)
      const idpFetch = async (...[input]: Parameters<typeof fetch>) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return Response.json(discovery)
        }
        if (url === discovery.token_endpoint) {
          return Response.json({ access_token: 'idp-access-token', token_type: 'Bearer', id_token: idToken })
        }
        if (url === discovery.jwks_uri) {
          return Response.json({ keys: [publicJwk] })
        }
        throw new Error(`Unexpected OIDC request: ${url}`)
      }

      const cookieOf = (response: Response) =>
        response.headers
          .getSetCookie()
          .map((entry) => entry.split(';')[0])
          .join('; ')

      return withOidcFetch(
        async () => {
          const { createAuth } = await import('./auth')
          const auth = createAuth(db)
          const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)
          const start = await app.handle(
            new Request('http://localhost/v1/api/auth/sign-in/sso', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ providerId, callbackURL }),
            }),
          )
          if (!start.ok) {
            return { status: start.status, location: null, sessionUserId: undefined }
          }
          const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')

          const callback = await app.handle(
            new Request(`http://localhost/v1/api/auth/sso/callback/${providerId}?code=idp-code&state=${state}`, {
              headers: { Cookie: cookieOf(start) },
            }),
          )
          const session = await auth.api.getSession({ headers: new Headers({ Cookie: cookieOf(callback) }) })
          return {
            status: callback.status,
            location: callback.headers.get('location'),
            sessionUserId: session?.user.id,
          }
        },
        Object.assign(idpFetch, { preconnect: globalThis.fetch.preconnect }),
      )
    }

    const ssoAccountCount = (userId: string) =>
      db.$count(account, and(eq(account.userId, userId), eq(account.providerId, 'sso')))

    it('signs an existing email-OTP user in and links the IdP identity to them', async () => {
      const { createAuth } = await import('./auth')
      const { user: existing } = await signInByEmailCode(createAuth(db))
      await claimEmailDomain(existing.email)

      const { location, sessionUserId } = await signInThroughIdp(existing.email)
      expect(location).toBe(callbackURL)
      expect(sessionUserId).toBe(existing.id)
      expect(await ssoAccountCount(existing.id)).toBe(1)
    })

    it('links an existing email-OTP user when the IdP sends no email_verified claim, as Entra does', async () => {
      const { createAuth } = await import('./auth')
      const { user: existing } = await signInByEmailCode(createAuth(db))
      await claimEmailDomain(existing.email)

      const { location, sessionUserId } = await signInThroughIdp(existing.email, { claims: {} })
      expect(location).toBe(callbackURL)
      expect(sessionUserId).toBe(existing.id)
      expect(await ssoAccountCount(existing.id)).toBe(1)
    })

    it('control: sends a local account on an unclaimed domain to review, unlinked', async () => {
      const email = `unverified-${crypto.randomUUID()}@unclaimed.example`
      const [local] = await db
        .insert(user)
        .values({ id: crypto.randomUUID(), name: 'Unverified', email, emailVerified: false })
        .returning()

      expect((await signInThroughIdp(email)).location).toContain('error=LINK_REVIEW_PENDING')
      expect(await ssoAccountCount(local.id)).toBe(0)
    })

    it('audits an OIDC sign-in and a refused one, the refusal by its error code with no user', async () => {
      const { createAuth } = await import('./auth')
      const { user: existing } = await signInByEmailCode(createAuth(db))
      await claimEmailDomain(existing.email)
      await signInThroughIdp(existing.email)
      const stranger = `unverified-${crypto.randomUUID()}@unclaimed.example`
      await db
        .insert(user)
        .values({ id: crypto.randomUUID(), name: 'Unverified', email: stranger, emailVerified: false })
      const before = new Date()
      await signInThroughIdp(stranger, { claims: { email_verified: false } })

      const events = await db
        .select()
        .from(auditEvent)
        .where(and(eq(auditEvent.action, 'auth.sign_in'), eq(auditEvent.connectionId, envSsoConnectionId)))
      const successes = events.filter((event) => event.actorId === existing.id)
      expect(successes).toMatchObject([{ outcome: 'success', metadata: { method: 'oidc' } }])
      // Recorded once, in the sign-in's transaction, naming the session that transaction created.
      const sessions = await db.select().from(sessionTable).where(eq(sessionTable.userId, existing.id))
      expect(sessions.map((row) => row.id)).toContain((successes[0].metadata as { sessionId: string }).sessionId)
      expect(events.filter((event) => event.occurredAt >= before && event.outcome === 'failure')).toMatchObject([
        { outcome: 'failure', reason: 'account_not_linked', actorId: null, metadata: { method: 'oidc' } },
      ])
    })

    it('links a new IdP identity to a user the provider signed up before', async () => {
      const email = `sso-user-${crypto.randomUUID()}@example.com`
      await claimEmailDomain(email)
      expect((await signInThroughIdp(email)).location).toBe(callbackURL)
      const [ssoUser] = await db.select().from(user).where(eq(user.email, email))
      expect(ssoUser.emailVerified).toBe(false)

      // Each sign-in carries a new subject, as after moving IdP or switching between OIDC and SAML.
      const { location, sessionUserId } = await signInThroughIdp(email)
      expect(sessionUserId).toBe(ssoUser.id)
      expect(location).toBe(callbackURL)
      expect(await ssoAccountCount(ssoUser.id)).toBe(2)
    })

    it.each([false, 'false'])(
      'leaves a verified user unlinked when the IdP says email_verified is %p',
      async (emailVerified) => {
        const { createAuth } = await import('./auth')
        const { user: existing } = await signInByEmailCode(createAuth(db))

        const { location } = await signInThroughIdp(existing.email, { claims: { email_verified: emailVerified } })
        expect(location).toContain('error=account+not+linked')
        expect(await ssoAccountCount(existing.id)).toBe(0)
      },
    )

    it('grants a bootstrap admin email admin at its first SSO sign-in when the IdP verifies it', async () => {
      const email = `bootstrap-${crypto.randomUUID()}@example.com`
      getSettingsSpy.mockReturnValue({ ...baseSettings, oidcIssuer: oidcIssuerUrl, bootstrapAdminEmails: email })

      const { sessionUserId } = await signInThroughIdp(email)

      const grants = await db
        .select({ role: memberRoleGrant.role })
        .from(memberRoleGrant)
        .innerJoin(orgMembership, eq(orgMembership.id, memberRoleGrant.membershipId))
        .where(eq(orgMembership.userId, sessionUserId!))
      expect(grants).toEqual([{ role: 'admin' }])
    })

    it.each([false, 'false'])(
      'refuses a new identity whose email the IdP says is unverified (%p), creating no user and granting no admin',
      async (emailVerified) => {
        const email = `bootstrap-${crypto.randomUUID()}@example.com`
        getSettingsSpy.mockReturnValue({ ...baseSettings, oidcIssuer: oidcIssuerUrl, bootstrapAdminEmails: email })

        const { location, sessionUserId } = await signInThroughIdp(email, { claims: { email_verified: emailVerified } })

        expect(location).toContain('error=SSO_EMAIL_UNVERIFIED')
        expect(sessionUserId).toBeUndefined()
        expect(await db.$count(user, eq(user.email, email))).toBe(0)
      },
    )

    it("signs a returning identity in to its own user after the IdP moves it to another user's email", async () => {
      const { createAuth } = await import('./auth')
      const { user: other } = await signInByEmailCode(createAuth(db))
      const subject = crypto.randomUUID()
      const email = `mover-${crypto.randomUUID()}@example.com`
      expect((await signInThroughIdp(email, { subject })).location).toBe(callbackURL)
      const [mover] = await db.select().from(user).where(eq(user.email, email))

      const { location, sessionUserId } = await signInThroughIdp(other.email, { subject })
      expect(sessionUserId).toBe(mover.id)
      expect(location).toBe(callbackURL)
      expect(await ssoAccountCount(other.id)).toBe(0)
    })

    describe('with the provider config sealed or plaintext', () => {
      const rawOidcConfig = async () => {
        const [row] = await db
          .select({ value: sql<string>`${ssoProvider.oidcConfig}` })
          .from(ssoProvider)
          .where(eq(ssoProvider.id, envSsoConnectionId))
        return row.value
      }

      const rawAccessToken = async (userId: string) => {
        const [row] = await db
          .select({ token: account.accessToken })
          .from(account)
          .where(and(eq(account.userId, userId), eq(account.providerId, 'sso')))
        return row.token
      }

      it('signs in against a sealed config, and stores the access token encrypted', async () => {
        const raw = await rawOidcConfig()
        expect(isSealed(raw)).toBe(true)
        expect(raw).not.toContain(baseSettings.oidcClientSecret!)

        const { createAuth } = await import('./auth')
        const { user: existing } = await signInByEmailCode(createAuth(db))
        await claimEmailDomain(existing.email)

        expect((await signInThroughIdp(existing.email)).sessionUserId).toBe(existing.id)
        const token = await rawAccessToken(existing.id)
        expect(token).toBeTruthy()
        expect(token).not.toBe('idp-access-token')
      })

      it('signs in against a plaintext config written by the previous release', async () => {
        const sealed = await rawOidcConfig()
        const plaintext = openSecret(sealed)
        await db.execute(sql`update sso_provider set oidc_config = ${plaintext} where id = ${envSsoConnectionId}`)
        expect(isSealed(await rawOidcConfig())).toBe(false)

        const { createAuth } = await import('./auth')
        const { user: existing } = await signInByEmailCode(createAuth(db))
        await claimEmailDomain(existing.email)

        expect((await signInThroughIdp(existing.email)).sessionUserId).toBe(existing.id)
      })
    })

    describe('through a provider row stored in the database', () => {
      const storedIdp = { providerId: storedProviderId, issuer: storedIssuerUrl }

      beforeEach(async () => {
        await insertStoredProvider(db)
      })

      afterEach(async () => {
        await db.delete(ssoProvider)
      })

      it('refuses to sign an existing verified user in', async () => {
        const { createAuth } = await import('./auth')
        const { user: existing } = await signInByEmailCode(createAuth(db))

        expect((await signInThroughIdp(existing.email, storedIdp)).status).toBe(403)
        expect(
          await db.$count(account, and(eq(account.userId, existing.id), eq(account.providerId, storedProviderId))),
        ).toBe(0)
      })

      it('refuses to create a new user', async () => {
        const email = `newcomer-${crypto.randomUUID()}@example.com`

        expect((await signInThroughIdp(email, storedIdp)).status).toBe(403)
        expect(await db.$count(user, eq(user.email, email))).toBe(0)
      })
    })
  })

  describe('several SSO connections', () => {
    const callbackURL = 'http://localhost:1420/'
    const secondProviderId = 'keycloak'
    let signingKey: CryptoKey
    let publicJwk: JWK
    let secondConnectionId: string

    beforeAll(async () => {
      const keyPair = await generateKeyPair('RS256', { extractable: true })
      signingKey = keyPair.privateKey
      publicJwk = { ...(await exportJWK(keyPair.publicKey)), alg: 'RS256' }
    })

    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: oidcIssuerUrl,
      })
      await seedEnvConnection()
      secondConnectionId = await createSsoConnection(db, {
        name: 'Keycloak',
        providerId: secondProviderId,
        protocol: {
          oidc: { issuer: secondIssuerUrl, clientId: baseSettings.oidcClientId, clientSecret: 'keycloak-secret' },
        },
      })
    })

    afterEach(async () => {
      const connectionIds = [secondConnectionId]
      await db.delete(membershipSource).where(inArray(membershipSource.identityConnectionId, connectionIds))
      await db.delete(linkReview).where(inArray(linkReview.identityConnectionId, connectionIds))
      await db.delete(identityConnection).where(inArray(identityConnection.id, connectionIds))
      await db.delete(ssoProvider).where(eq(ssoProvider.providerId, secondProviderId))
    })

    /**
     * Complete an OIDC sign-in through `providerId`, whose IdP vouches for `email`. `sessionCookie`
     * makes it the browser of a signed-in user.
     */
    const signIn = async (
      providerId: string,
      email: string,
      {
        subject = crypto.randomUUID(),
        claims = { email_verified: true } as Record<string, unknown>,
        sessionCookie,
      }: {
        subject?: string
        claims?: Record<string, unknown>
        sessionCookie?: string
      } = {},
    ) => {
      const issuer = providerId === secondProviderId ? secondIssuerUrl : oidcIssuerUrl
      const idToken = await new SignJWT({ email, name: 'SSO User', ...claims })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer(issuer)
        .setAudience(baseSettings.oidcClientId)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(signingKey)
      const discovery = discoveryDocumentFor(issuer)
      const idpFetch = async (...[input]: Parameters<typeof fetch>) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return Response.json(discovery)
        }
        if (url === discovery.token_endpoint) {
          return Response.json({ access_token: 'idp-access-token', token_type: 'Bearer', id_token: idToken })
        }
        if (url === discovery.jwks_uri) {
          return Response.json({ keys: [publicJwk] })
        }
        throw new Error(`Unexpected OIDC request: ${url}`)
      }
      const cookieOf = (response: Response) =>
        response.headers
          .getSetCookie()
          .map((entry) => entry.split(';')[0])
          .join('; ')

      return withOidcFetch(
        async () => {
          const { createAuth } = await import('./auth')
          const auth = createAuth(db)
          const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)
          const start = await app.handle(
            new Request('http://localhost/v1/api/auth/sign-in/sso', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(sessionCookie ? { Cookie: sessionCookie } : {}),
              },
              body: JSON.stringify({ providerId, callbackURL }),
            }),
          )
          if (!start.ok) {
            return { status: start.status, authorizeUrl: null, location: null, sessionUserId: undefined }
          }
          const authorizeUrl = new URL(((await start.json()) as { url: string }).url)
          const callbackCookie = [sessionCookie, cookieOf(start)].filter(Boolean).join('; ')
          const callback = await app.handle(
            new Request(
              `http://localhost/v1/api/auth/sso/callback/${providerId}?code=idp-code&state=${authorizeUrl.searchParams.get('state')}`,
              { headers: { Cookie: callbackCookie } },
            ),
          )
          const session = await auth.api.getSession({ headers: new Headers({ Cookie: cookieOf(callback) }) })
          return {
            status: callback.status,
            authorizeUrl,
            location: callback.headers.get('location'),
            sessionUserId: session?.user.id,
          }
        },
        Object.assign(idpFetch, { preconnect: globalThis.fetch.preconnect }),
      )
    }

    const pairWithScim = (status: 'active' | 'scim_retiring' | 'scim_retired' = 'active') =>
      db
        .update(identityConnection)
        .set({ scimConnectionId: `scim-${crypto.randomUUID()}`, status })
        .where(eq(identityConnection.id, secondConnectionId))

    const sourcesOf = (userId: string) =>
      db
        .select({ kind: membershipSource.kind, connectionId: membershipSource.identityConnectionId })
        .from(membershipSource)
        .innerJoin(orgMembership, eq(orgMembership.id, membershipSource.membershipId))
        .where(eq(orgMembership.userId, userId))

    const userCount = (email: string) => db.$count(user, eq(user.email, email))

    /** A member SCIM provisioned on the second connection, who already signed in through it once. */
    const insertScimMember = async (subject: string) => {
      const email = `scim-${crypto.randomUUID()}@example.com`
      const [member] = await db
        .insert(user)
        .values({ id: crypto.randomUUID(), name: 'SCIM User', email, emailVerified: true })
        .returning()
      const [membership] = await db
        .insert(orgMembership)
        .values({ id: crypto.randomUUID(), orgId: getCurrentOrganizationId(), userId: member.id })
        .returning()
      await db.insert(membershipSource).values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        membershipId: membership.id,
        kind: 'scim',
        identityConnectionId: secondConnectionId,
      })
      await db.insert(account).values({
        id: crypto.randomUUID(),
        accountId: subject,
        providerId: secondProviderId,
        userId: member.id,
        updatedAt: new Date(),
      })
      return { member, membership }
    }

    it('sends each connection to its own IdP and admits each subject through its own connection', async () => {
      const envEmail = `entra-${crypto.randomUUID()}@example.com`
      const secondEmail = `keycloak-${crypto.randomUUID()}@example.com`

      const viaEnv = await signIn('sso', envEmail)
      const viaSecond = await signIn(secondProviderId, secondEmail)

      expect(viaEnv.authorizeUrl?.origin).toBe(oidcIssuerUrl)
      expect(viaSecond.authorizeUrl?.origin).toBe(secondIssuerUrl)
      expect(viaEnv.location).toBe(callbackURL)
      expect(viaSecond.location).toBe(callbackURL)
      expect(await sourcesOf(viaEnv.sessionUserId!)).toEqual([{ kind: 'sso', connectionId: envSsoConnectionId }])
      expect(await sourcesOf(viaSecond.sessionUserId!)).toEqual([{ kind: 'sso', connectionId: secondConnectionId }])
      expect(
        await db.$count(
          account,
          and(eq(account.userId, viaSecond.sessionUserId!), eq(account.providerId, secondProviderId)),
        ),
      ).toBe(1)
    })

    it('creates no user for an unprovisioned subject when the connection requires a SCIM record', async () => {
      await pairWithScim()
      const email = `unprovisioned-${crypto.randomUUID()}@example.com`

      const { location, sessionUserId } = await signIn(secondProviderId, email)

      expect(location).toContain('error=ACCESS_NOT_MEMBER')
      expect(sessionUserId).toBeUndefined()
      expect(await userCount(email)).toBe(0)
      const failures = await db
        .select()
        .from(auditEvent)
        .where(
          and(
            eq(auditEvent.action, 'auth.sign_in'),
            eq(auditEvent.connectionId, secondConnectionId),
            eq(auditEvent.outcome, 'failure'),
          ),
        )
      expect(failures).toMatchObject([{ reason: 'ACCESS_NOT_MEMBER', metadata: { method: 'oidc' } }])
    })

    it('never links a SCIM connection subject to a verified user by email', async () => {
      await pairWithScim()
      const { createAuth } = await import('./auth')
      const { user: existing } = await signInByEmailCode(createAuth(db))

      const { sessionUserId } = await signIn(secondProviderId, existing.email)

      expect(sessionUserId).toBeUndefined()
      expect(
        await db.$count(account, and(eq(account.userId, existing.id), eq(account.providerId, secondProviderId))),
      ).toBe(0)
    })

    it.each([
      { emailVerified: true, admitted: true },
      { emailVerified: false, admitted: false },
    ])(
      'admits a bootstrap admin email on a SCIM connection before SCIM provisions it, only when verified (%p)',
      async ({ emailVerified, admitted }) => {
        await pairWithScim()
        const email = `bootstrap-${crypto.randomUUID()}@example.com`
        getSettingsSpy.mockReturnValue({ ...baseSettings, oidcIssuer: oidcIssuerUrl, bootstrapAdminEmails: email })

        const { sessionUserId } = await signIn(secondProviderId, email, { claims: { email_verified: emailVerified } })

        if (!admitted) {
          expect(sessionUserId).toBeUndefined()
          expect(await userCount(email)).toBe(0)
          return
        }
        expect(await sourcesOf(sessionUserId!)).toEqual([{ kind: 'bootstrap', connectionId: null }])
      },
    )

    it('refuses an unlisted address on a SCIM connection even with bootstrap admins configured', async () => {
      await pairWithScim()
      getSettingsSpy.mockReturnValue({
        ...baseSettings,
        oidcIssuer: oidcIssuerUrl,
        bootstrapAdminEmails: 'someone-else@example.com',
      })
      const email = `unlisted-${crypto.randomUUID()}@example.com`

      expect((await signIn(secondProviderId, email)).location).toContain('error=ACCESS_NOT_MEMBER')
      expect(await userCount(email)).toBe(0)
    })

    it.each(['scim_retiring', 'scim_retired'] as const)(
      'admits a first login once the SCIM side is %s',
      async (status) => {
        await pairWithScim(status)
        const email = `after-retirement-${crypto.randomUUID()}@example.com`

        const { sessionUserId } = await signIn(secondProviderId, email)

        expect(await sourcesOf(sessionUserId!)).toEqual([{ kind: 'sso', connectionId: secondConnectionId }])
      },
    )

    it.each(['scim_retiring', 'scim_retired'] as const)(
      'lets a SCIM-provisioned member in through the SSO side once the SCIM side is %s',
      async (status) => {
        const subject = crypto.randomUUID()
        const { member } = await insertScimMember(subject)
        await pairWithScim(status)

        const { location, sessionUserId } = await signIn(secondProviderId, member.email, { subject })

        expect(location).toBe(callbackURL)
        expect(sessionUserId).toBe(member.id)
        expect(await sourcesOf(member.id)).toContainEqual({ kind: 'sso', connectionId: secondConnectionId })
        expect(
          await db.$count(
            auditEvent,
            and(eq(auditEvent.action, 'member.source_added'), eq(auditEvent.targetId, member.id)),
          ),
        ).toBe(1)
      },
    )

    it('still refuses a blocked member after the SCIM side is retired', async () => {
      const subject = crypto.randomUUID()
      const { member, membership } = await insertScimMember(subject)
      await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, membership.id))
      await pairWithScim('scim_retired')

      const { location, sessionUserId } = await signIn(secondProviderId, member.email, { subject })

      expect(location).toContain('error=ACCESS_BLOCKED')
      expect(sessionUserId).toBeUndefined()
    })

    it('never email-links an SSO-only connection subject to a user a SCIM connection manages', async () => {
      const { member } = await insertScimMember(crypto.randomUUID())

      const { sessionUserId } = await signIn('sso', member.email)

      expect(sessionUserId).toBeUndefined()
      expect(await db.$count(account, and(eq(account.userId, member.id), eq(account.providerId, 'sso')))).toBe(0)
    })

    it.each(['scimSubject', 'scimUser'] as const)(
      'never email-links to a user the SCIM plugin linked (%s) before any membership source exists',
      async (table) => {
        const email = `scim-created-${crypto.randomUUID()}@example.com`
        const [created] = await db
          .insert(user)
          .values({ id: crypto.randomUUID(), name: 'SCIM Created', email, emailVerified: true })
          .returning()
        const now = new Date()
        if (table === 'scimSubject') {
          await db
            .insert(scimSubject)
            .values({ id: crypto.randomUUID(), userId: created.id, revision: 1, createdAt: now, updatedAt: now })
        } else {
          const key = crypto.randomUUID()
          await db.insert(scimUser).values({
            id: crypto.randomUUID(),
            connectionId: 'scim-entra',
            provisioningDomainId: getCurrentOrganizationId(),
            userId: created.id,
            connectionUserKey: key,
            userName: email,
            userNameKey: `name-${key}`,
            primaryEmail: email,
            workEmailValueIndex: email,
            emailValueIndex: email,
            displayName: 'SCIM Created',
            formattedName: 'SCIM Created',
            serializedEmails: '[]',
            active: true,
            orderKey: `order-${key}`,
            createdAt: now,
            updatedAt: now,
          })
        }

        try {
          const { sessionUserId } = await signIn('sso', email)

          expect(sessionUserId).toBeUndefined()
          expect(await db.$count(account, and(eq(account.userId, created.id), eq(account.providerId, 'sso')))).toBe(0)
        } finally {
          // A half-built SCIM link left in the shared database breaks the SCIM suite's decommission walk.
          await db.delete(user).where(eq(user.id, created.id))
        }
      },
    )

    describe('linking across connections', () => {
      const accountsOn = (userId: string, providerId: string) =>
        db.$count(account, and(eq(account.userId, userId), eq(account.providerId, providerId)))

      const linkEvents = (userId: string) =>
        db
          .select()
          .from(auditEvent)
          .where(and(eq(auditEvent.action, 'link.created'), eq(auditEvent.targetId, userId)))

      /** A user who signed up by email code, with a session cookie for their browser. */
      const signedInUser = async () => {
        const { createAuth } = await import('./auth')
        return signInByEmailCode(createAuth(db))
      }

      /** A user who signs in through the env connection already. */
      const envSsoUser = async () => {
        const { user: existing, cookie } = await signedInUser()
        await claimEmailDomain(existing.email)
        expect((await signIn('sso', existing.email)).sessionUserId).toBe(existing.id)
        return { existing, cookie }
      }

      it('links an email-code user on the env provider when it claims their domain, with an audit event', async () => {
        const { user: existing } = await signedInUser()
        await claimEmailDomain(existing.email)

        expect((await signIn('sso', existing.email)).sessionUserId).toBe(existing.id)
        expect(await accountsOn(existing.id, 'sso')).toBe(1)
        expect(await linkEvents(existing.id)).toEqual([
          expect.objectContaining({
            actorType: 'system',
            connectionId: envSsoConnectionId,
            metadata: { tier: 'domain' },
          }),
        ])
      })

      it('refuses another connection into review instead of email-linking a user of the env provider', async () => {
        const { user: admin } = await signedInUser()
        const { existing } = await envSsoUser()
        const subject = crypto.randomUUID()

        const { location, sessionUserId } = await signIn(secondProviderId, existing.email, { subject })

        expect(location).toContain('error=LINK_REVIEW_PENDING')
        expect(sessionUserId).toBeUndefined()
        expect(await accountsOn(existing.id, secondProviderId)).toBe(0)
        const reviews = await db
          .select()
          .from(linkReview)
          .where(eq(linkReview.identityConnectionId, secondConnectionId))
        expect(reviews).toEqual([
          expect.objectContaining({
            trigger: 'sso_sign_in',
            externalId: subject,
            candidateUserId: existing.id,
            status: 'pending',
          }),
        ])

        await approveLinkReview(db, { reviewId: reviews[0].id, actorId: admin.id })
        const approved = await signIn(secondProviderId, existing.email, { subject })

        expect(approved.sessionUserId).toBe(existing.id)
        expect(await accountsOn(existing.id, secondProviderId)).toBe(1)
        const [linked] = await db.select().from(linkReview).where(eq(linkReview.id, reviews[0].id))
        expect(linked.status).toBe('linked')
        // Their env provider identity was linked by domain first; this connection's link is the review.
        expect((await linkEvents(existing.id)).filter((event) => event.connectionId === secondConnectionId)).toEqual([
          expect.objectContaining({ metadata: { tier: 'review', reviewId: linked.id } }),
        ])
      })

      it('never links an email-code user by email alone, even one who holds a role', async () => {
        const { user: existing } = await signedInUser()
        await grantTestAdmin(db, existing.id)

        const { location, sessionUserId } = await signIn(secondProviderId, existing.email)

        expect(location).toContain('error=LINK_REVIEW_PENDING')
        expect(sessionUserId).toBeUndefined()
        expect(await accountsOn(existing.id, secondProviderId)).toBe(0)
      })

      it('links another connection automatically when it claims the verified domain', async () => {
        const domain = `claimed-${crypto.randomUUID().slice(0, 8)}.example`
        const email = `ada@${domain}`
        expect((await signIn('sso', email)).location).toBe(callbackURL)
        const [existing] = await db.select().from(user).where(eq(user.email, email))
        await db.insert(orgDomain).values({
          id: crypto.randomUUID(),
          orgId: getCurrentOrganizationId(),
          domain,
          verificationToken: crypto.randomUUID(),
          verifiedAt: new Date(),
          claimedByConnectionId: secondConnectionId,
        })

        const { sessionUserId } = await signIn(secondProviderId, email)

        expect(sessionUserId).toBe(existing.id)
        expect(await linkEvents(existing.id)).toEqual([
          expect.objectContaining({
            actorType: 'system',
            connectionId: secondConnectionId,
            metadata: { tier: 'domain' },
          }),
        ])
      })

      it('refuses a new identity on a connection that does not claim the email domain another one does', async () => {
        const email = `ada@claimed-${crypto.randomUUID().slice(0, 8)}.example`
        await claimEmailDomain(email, secondConnectionId)

        const { location, sessionUserId } = await signIn('sso', email)

        expect(location).toContain('error=SSO_DOMAIN_CLAIMED_ELSEWHERE')
        expect(sessionUserId).toBeUndefined()
        expect(await userCount(email)).toBe(0)
        expect((await signIn(secondProviderId, email)).location).toBe(callbackURL)
        expect(await userCount(email)).toBe(1)
      })

      it('still creates a new user when no connection claims the domain, or this one does', async () => {
        const unclaimed = `ada@open-${crypto.randomUUID().slice(0, 8)}.example`
        const claimed = `bob@own-${crypto.randomUUID().slice(0, 8)}.example`
        await claimEmailDomain(claimed, secondConnectionId)

        expect((await signIn('sso', unclaimed)).location).toBe(callbackURL)
        expect((await signIn(secondProviderId, claimed)).location).toBe(callbackURL)
        expect(await userCount(unclaimed)).toBe(1)
        expect(await userCount(claimed)).toBe(1)
      })

      it('never links the user signed in to the browser, as on a shared machine', async () => {
        const { user: existing, cookie } = await signedInUser()
        const idpEmail = `someone-else-${crypto.randomUUID()}@example.com`

        const { sessionUserId } = await signIn(secondProviderId, idpEmail, { sessionCookie: cookie })

        expect(sessionUserId).not.toBe(existing.id)
        expect(await accountsOn(existing.id, secondProviderId)).toBe(0)
      })
    })

    it('refuses sign-in and callbacks on a retired connection', async () => {
      await db
        .update(identityConnection)
        .set({ status: 'retired' })
        .where(eq(identityConnection.id, secondConnectionId))

      expect((await signIn(secondProviderId, `retired-${crypto.randomUUID()}@example.com`)).status).toBe(403)
    })

    it('refuses a sign-in that names no provider', async () => {
      await withOidcFetch(async () => {
        const { createAuth } = await import('./auth')
        const app = new Elysia({ prefix: '/v1' }).mount(createAuth(db).handler)

        const res = await app.handle(
          new Request('http://localhost/v1/api/auth/sign-in/sso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'someone@keycloak.test', callbackURL }),
          }),
        )

        expect(res.status).toBe(403)
      })
    })

    describe('a connection paired with a real SCIM side', () => {
      let scim: ScimClient

      beforeEach(async () => {
        const { createAuth } = await import('./auth')
        const auth = createAuth(db)
        const actorId = `scim-admin-${crypto.randomUUID()}`
        await db
          .insert(user)
          .values({ id: actorId, name: 'Admin', email: `${actorId}@example.com`, emailVerified: true })
        const { token } = await createScimConnection(auth, { actorId, identityConnectionId: secondConnectionId })
        const app = new Elysia({ prefix: '/v1' }).use(createBetterAuthPlugin(db).plugin)
        scim = createScimClient((request) => app.handle(request), token)
      })

      /** Provision a user whose `externalId` is `externalId`; returns their Better Auth user id. */
      const provision = async (externalId: string) => {
        const email = `provisioned-${crypto.randomUUID()}@example.com`
        const created = await scim.call('POST', '/Users', { body: keycloakUser(email, email, externalId) })
        expect(created.status).toBe(201)
        const [row] = await db.select({ id: user.id }).from(user).where(eq(user.email, email))
        return { userId: row.id, scimId: created.body.id! }
      }

      it('signs an Entra subject into its SCIM user by oid, whatever its sub and email', async () => {
        await db
          .update(identityConnection)
          .set({ matchClaim: 'oid' })
          .where(eq(identityConnection.id, secondConnectionId))
        const oid = crypto.randomUUID()
        const { userId } = await provision(oid)
        const idpEmail = `entra-alias-${crypto.randomUUID()}@example.com`

        const first = await signIn(secondProviderId, idpEmail, { claims: { oid } })
        const second = await signIn(secondProviderId, idpEmail, { claims: { oid } })

        expect(first.location).toBe(callbackURL)
        expect(first.sessionUserId).toBe(userId)
        expect(second.sessionUserId).toBe(userId)
        expect(await userCount(idpEmail)).toBe(0)
      })

      it('signs an Okta or Keycloak subject into its SCIM user by sub, recording the first link only', async () => {
        const subject = crypto.randomUUID()
        const { userId } = await provision(subject)

        const { sessionUserId } = await signIn(secondProviderId, `kc-${crypto.randomUUID()}@example.com`, { subject })
        await signIn(secondProviderId, `kc-${crypto.randomUUID()}@example.com`, { subject })

        expect(sessionUserId).toBe(userId)
        const links = await db
          .select()
          .from(auditEvent)
          .where(and(eq(auditEvent.action, 'link.created'), eq(auditEvent.targetId, userId)))
        expect(links).toEqual([
          expect.objectContaining({ connectionId: secondConnectionId, metadata: { tier: 'scim_record' } }),
        ])
      })

      it('refuses a sign-in that carries no match claim', async () => {
        await db
          .update(identityConnection)
          .set({ matchClaim: 'oid' })
          .where(eq(identityConnection.id, secondConnectionId))

        const { location, sessionUserId } = await signIn(secondProviderId, `no-oid-${crypto.randomUUID()}@example.com`)

        expect(location).toContain('error=SSO_MATCH_CLAIM_MISSING')
        expect(sessionUserId).toBeUndefined()
      })

      it.each(['deactivated', 'deleted'] as const)('refuses a subject whose SCIM record was %s', async (change) => {
        const subject = crypto.randomUUID()
        const { scimId } = await provision(subject)
        const changed =
          change === 'deleted'
            ? await scim.call('DELETE', `/Users/${scimId}`)
            : await scim.patch(`/Users/${scimId}`, [{ op: 'replace', path: 'active', value: false }])
        expect(changed.status).toBeLessThan(300)

        const { location, sessionUserId } = await signIn(secondProviderId, `gone-${crypto.randomUUID()}@example.com`, {
          subject,
        })

        expect(location).toContain('error=ACCESS_DEPROVISIONED')
        expect(sessionUserId).toBeUndefined()
      })
    })
  })

  describe('OIDC configuration validation', () => {
    it('should throw when OIDC_ISSUER is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: '',
        oidcClientId: 'some-client',
        oidcClientSecret: 'some-secret',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('OIDC_ISSUER')
    })

    it('should throw when OIDC_CLIENT_ID is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: 'https://idp.example.com',
        oidcClientId: '',
        oidcClientSecret: 'some-secret',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('OIDC_CLIENT_ID')
    })

    it('should throw when OIDC_CLIENT_SECRET is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: 'https://idp.example.com',
        oidcClientId: 'some-client',
        oidcClientSecret: '',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('OIDC_CLIENT_SECRET')
    })
  })

  describe('SSO endpoint unavailable in consumer mode', () => {
    it('should reject SSO sign-in when AUTH_MODE=consumer', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        authMode: 'consumer' as const,
        oidcIssuer: '',
        oidcClientId: '',
        oidcClientSecret: '',
      })

      const { createAuth } = await import('./auth')
      const auth = createAuth(db)
      const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)

      const res = await app.handle(
        new Request('http://localhost/v1/api/auth/sign-in/sso', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'sso',
            callbackURL: 'http://localhost:1420/',
          }),
        }),
      )

      expect(res.ok).toBe(false)
    })
  })

  describe('SSO provider self-registration', () => {
    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        oidcIssuer: oidcIssuerUrl,
      })
      await seedEnvConnection()
    })

    afterEach(async () => {
      await db.delete(ssoProvider)
    })

    it('refuses an ordinary session and stores no provider', async () => {
      const { createAuth } = await import('./auth')
      const auth = createAuth(db)
      const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)
      const cookie = await createSessionCookie(auth, db)

      const res = await app.handle(
        new Request('http://localhost/v1/api/auth/sso/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            providerId: 'attacker-idp',
            issuer: 'https://attacker.test',
            domain: 'attacker.test',
            oidcConfig: {
              clientId: 'attacker-client',
              clientSecret: 'attacker-secret',
              skipDiscovery: true,
              authorizationEndpoint: 'https://attacker.test/authorize',
              tokenEndpoint: 'http://169.254.169.254/token',
              jwksEndpoint: 'http://169.254.169.254/jwks',
            },
          }),
        }),
      )

      expect(res.status).toBe(403)
      expect(await db.$count(ssoProvider, eq(ssoProvider.providerId, 'attacker-idp'))).toBe(0)
    })

    it('refuses the owner of a stored provider row an edit', async () => {
      const { createAuth } = await import('./auth')
      const auth = createAuth(db)
      const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)
      const { cookie, user: owner } = await signInByEmailCode(auth)
      await insertStoredProvider(db, owner.id)

      const res = await app.handle(
        new Request('http://localhost/v1/api/auth/sso/update-provider', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            providerId: storedProviderId,
            oidcConfig: { tokenEndpoint: 'https://elsewhere.example.com/token' },
          }),
        }),
      )

      expect(res.status).toBe(403)
      const [stored] = await db.select().from(ssoProvider).where(eq(ssoProvider.providerId, storedProviderId))
      expect(stored?.oidcConfig).toBe(storedOidcConfig)
    })

    it('refuses a callback for any other provider', async () => {
      const { createAuth } = await import('./auth')
      const app = new Elysia({ prefix: '/v1' }).mount(createAuth(db).handler)
      await insertStoredProvider(db)

      const res = await app.handle(
        new Request(`http://localhost/v1/api/auth/sso/callback/${storedProviderId}?code=idp-code&state=any-state`),
      )

      expect(res.status).toBe(403)
    })

    it('keeps every SSO plugin route behind the provider check', () => {
      // isForeignSsoRequest only inspects these prefixes, so a route outside them would skip the check.
      const paths = Object.values(sso({ providersLimit: 0 }).endpoints).map((endpoint) => endpoint.path)

      expect(paths.filter((path) => path !== '/sign-in/sso' && !path.startsWith('/sso/'))).toEqual([])
    })
  })

  // GH #1526: desktop OIDC sign-in runs in the system browser alongside the web client.
  // Isolating the desktop session cookie keeps web and desktop on independent sessions so
  // each can bind its own write-once `session.deviceId` (THU-873) regardless of login order.
  describe('desktop and web OIDC session isolation (GH #1526)', () => {
    const backendOrigin = 'http://localhost:8000'
    const webCallbackUrl = 'http://localhost:1420/'
    const desktopClientState = 'd'.repeat(43)
    let signingKey: CryptoKey
    let publicJwk: JWK

    type StoredCookie = { value: string; path: string }

    /** Minimal RFC 6265 path-aware browser cookie jar for exercising web + desktop in one browser. */
    const createBrowserJar = () => {
      const cookies = new Map<string, StoredCookie>()
      const keyOf = (name: string, path: string) => `${path}\0${name}`

      const apply = (response: Response) => {
        for (const raw of response.headers.getSetCookie()) {
          const [pair, ...attrs] = raw.split(';')
          const eq = pair.indexOf('=')
          if (eq === -1) {
            continue
          }
          const name = pair.slice(0, eq).trim()
          const value = pair.slice(eq + 1).trim()
          const pathAttr = attrs.find((a) => a.trim().toLowerCase().startsWith('path='))
          const path = pathAttr ? pathAttr.split('=').slice(1).join('=').trim() : '/'
          const maxAgeAttr = attrs.find((a) => a.trim().toLowerCase().startsWith('max-age='))
          const maxAge = maxAgeAttr ? Number(maxAgeAttr.split('=')[1]?.trim()) : undefined

          if (maxAge !== undefined && maxAge <= 0) {
            cookies.delete(keyOf(name, path))
          } else {
            cookies.set(keyOf(name, path), { value, path })
          }
        }
      }

      const headerFor = (pathname: string) => {
        const matched: string[] = []
        for (const [key, entry] of cookies) {
          const name = key.slice(entry.path.length + 1)
          const pathMatches = entry.path === '/' || pathname === entry.path || pathname.startsWith(`${entry.path}/`)
          if (pathMatches) {
            matched.push(`${name}=${entry.value}`)
          }
        }
        return matched.join('; ')
      }

      const get = (name: string, path = '/') => cookies.get(keyOf(name, path))?.value

      return { apply, headerFor, get }
    }

    beforeAll(async () => {
      const keyPair = await generateKeyPair('RS256', { extractable: true })
      signingKey = keyPair.privateKey
      publicJwk = { ...(await exportJWK(keyPair.publicKey)), alg: 'RS256' }
    })

    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        betterAuthUrl: backendOrigin,
        oidcIssuer: oidcIssuerUrl,
      })
      await seedEnvConnection()
    })

    const runWithDualClientApp = async (
      email: string,
      subject: string,
      fn: (ctx: {
        app: { handle: (request: Request) => Response | Promise<Response> }
        auth: ReturnType<typeof createBetterAuthPlugin>['auth']
        signInWeb: (jar: ReturnType<typeof createBrowserJar>) => Promise<void>
        signInDesktop: (jar: ReturnType<typeof createBrowserJar>) => Promise<string>
      }) => Promise<void>,
    ) => {
      const discovery = discoveryDocumentFor(oidcIssuerUrl)
      const makeIdToken = () =>
        new SignJWT({ email, name: 'Dual Client User', email_verified: true })
          .setProtectedHeader({ alg: 'RS256' })
          .setIssuer(oidcIssuerUrl)
          .setAudience(baseSettings.oidcClientId)
          .setSubject(subject)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(signingKey)

      const idpFetch = (async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url === `${oidcIssuerUrl}/.well-known/openid-configuration`) {
          return Response.json(discovery)
        }
        if (url === discovery.token_endpoint) {
          return Response.json({
            access_token: 'idp-access-token',
            token_type: 'Bearer',
            id_token: await makeIdToken(),
          })
        }
        if (url === discovery.jwks_uri) {
          return Response.json({ keys: [publicJwk] })
        }
        throw new Error(`Unexpected OIDC request: ${url}`)
      }) as typeof fetch

      await withOidcFetch(async () => {
        const { plugin, auth } = createBetterAuthPlugin(db)
        const app = new Elysia({ prefix: '/v1' }).use(plugin)
        const internalFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input.toString(), init)
          return app.handle(request)
        }) as typeof fetch
        app.use(createSsoDesktopCallbackRoutes(settingsModule.getSettings(), internalFetch))

        const signInWeb = async (jar: ReturnType<typeof createBrowserJar>) => {
          const start = await app.handle(
            new Request(`${backendOrigin}/v1/api/auth/sign-in/sso`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(jar.headerFor('/v1/api/auth/sign-in/sso')
                  ? { Cookie: jar.headerFor('/v1/api/auth/sign-in/sso') }
                  : {}),
              },
              body: JSON.stringify({ providerId: 'sso', callbackURL: webCallbackUrl }),
            }),
          )
          expect(start.ok).toBe(true)
          jar.apply(start)

          const authorizeUrl = new URL(((await start.json()) as { url: string }).url)
          const callbackPath = '/v1/api/auth/sso/callback/sso'
          const callback = await app.handle(
            new Request(
              `${backendOrigin}${callbackPath}?code=idp-code&state=${authorizeUrl.searchParams.get('state')}`,
              {
                headers: { Cookie: jar.headerFor(callbackPath) },
              },
            ),
          )
          expect(callback.status).toBe(302)
          expect(callback.headers.get('location')).toBe(webCallbackUrl)
          jar.apply(callback)
        }

        const signInDesktop = async (jar: ReturnType<typeof createBrowserJar>) => {
          const initiatePath = '/v1/api/auth/sso/desktop-initiate'
          const initiate = await app.handle(
            new Request(
              `${backendOrigin}${initiatePath}?loopback_port=17421&client_state=${desktopClientState}&provider_id=sso`,
              {
                headers: jar.headerFor(initiatePath) ? { Cookie: jar.headerFor(initiatePath) } : {},
              },
            ),
          )
          expect(initiate.status).toBe(302)
          jar.apply(initiate)

          const authorizeUrl = new URL(initiate.headers.get('location')!)
          const oidcCallbackPath = '/v1/api/auth/sso/callback/sso'
          const oidcCallback = await app.handle(
            new Request(
              `${backendOrigin}${oidcCallbackPath}?code=idp-code&state=${authorizeUrl.searchParams.get('state')}`,
              { headers: { Cookie: jar.headerFor(oidcCallbackPath) } },
            ),
          )
          expect(oidcCallback.status).toBe(302)
          // Must never set or overwrite the browser's Path=/ session cookie.
          expect(oidcCallback.headers.getSetCookie().some((c) => c.includes('better-auth.session_token'))).toBe(false)
          jar.apply(oidcCallback)

          const desktopCallbackUrl = new URL(oidcCallback.headers.get('location')!)
          expect(desktopCallbackUrl.pathname).toBe(desktopCallbackPath)

          const desktopCallback = await app.handle(
            new Request(desktopCallbackUrl, {
              headers: { Cookie: jar.headerFor(desktopCallbackUrl.pathname) },
            }),
          )
          expect(desktopCallback.status).toBe(302)
          jar.apply(desktopCallback)

          const loopbackUrl = new URL(desktopCallback.headers.get('location')!)
          expect(loopbackUrl.origin).toBe('http://127.0.0.1:17421')
          expect(loopbackUrl.searchParams.get('client_state')).toBe(desktopClientState)
          const token = loopbackUrl.searchParams.get('token')
          expect(token).toBeTruthy()
          return token!
        }

        await fn({ app, auth, signInWeb, signInDesktop })
      }, idpFetch)
    }

    it('preserves the web session and device binding when desktop signs in through the same browser', async () => {
      const email = `web-then-desktop-${crypto.randomUUID()}@example.com`
      const subject = crypto.randomUUID()

      await runWithDualClientApp(email, subject, async ({ app, auth, signInWeb, signInDesktop }) => {
        const jar = createBrowserJar()

        // 1. Web signs in and binds its session to Device A.
        await signInWeb(jar)
        const webCookieBefore = jar.get('better-auth.session_token')
        expect(webCookieBefore).toBeTruthy()

        const webSessionBefore = await auth.api.getSession({
          headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }),
        })
        expect(webSessionBefore?.session.id).toBeTruthy()
        expect(
          await linkSessionToDevice(db, webSessionBefore!.session.id, 'device-web', webSessionBefore!.user.id),
        ).toEqual({ status: 'bound' })

        // 2. Desktop signs in through the same system browser.
        const desktopBearer = await signInDesktop(jar)
        expect(jar.get('better-auth.session_token')).toBe(webCookieBefore)
        expect(jar.get('thunderbolt_desktop_sso_session', desktopCallbackPath)).toBeUndefined()

        // 3. Desktop binds its own independent session to Device B without conflict.
        const desktopSession = await auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }),
        })
        expect(desktopSession?.session.id).toBeTruthy()
        expect(desktopSession!.session.id).not.toBe(webSessionBefore!.session.id)
        expect(
          await linkSessionToDevice(db, desktopSession!.session.id, 'device-desktop', desktopSession!.user.id),
        ).toEqual({ status: 'bound' })

        // 4. Both clients remain authenticated and bound to their respective devices.
        const webSessionAfter = await auth.api.getSession({
          headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }),
        })
        expect(webSessionAfter?.session.id).toBe(webSessionBefore!.session.id)
        expect((webSessionAfter?.session as { deviceId?: string | null }).deviceId).toBe('device-web')

        const desktopSessionAfter = await auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }),
        })
        expect((desktopSessionAfter?.session as { deviceId?: string | null }).deviceId).toBe('device-desktop')

        // 5. Signing out of web revokes only the web session; desktop stays signed in.
        const signOut = await app.handle(
          new Request(`${backendOrigin}/v1/api/auth/sign-out`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'http://localhost:1420',
              Cookie: jar.headerFor('/v1/api/auth/sign-out'),
            },
            body: '{}',
          }),
        )
        expect(signOut.ok).toBe(true)
        expect(
          await auth.api.getSession({
            headers: new Headers({ Cookie: `better-auth.session_token=${webCookieBefore}` }),
          }),
        ).toBeNull()
        expect(
          (await auth.api.getSession({ headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }) }))?.session
            .id,
        ).toBe(desktopSession!.session.id)
      })
    })

    it('leaves no browser session cookie after desktop signs in first, so web mints its own session', async () => {
      const email = `desktop-then-web-${crypto.randomUUID()}@example.com`
      const subject = crypto.randomUUID()

      await runWithDualClientApp(email, subject, async ({ auth, signInWeb, signInDesktop }) => {
        const jar = createBrowserJar()

        // 1. Desktop signs in first and binds its session to Device B.
        const desktopBearer = await signInDesktop(jar)
        expect(jar.get('better-auth.session_token')).toBeUndefined()
        expect(jar.get('thunderbolt_desktop_sso_session', desktopCallbackPath)).toBeUndefined()

        const desktopSession = await auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }),
        })
        expect(desktopSession?.session.id).toBeTruthy()
        expect(
          await linkSessionToDevice(db, desktopSession!.session.id, 'device-desktop', desktopSession!.user.id),
        ).toEqual({ status: 'bound' })

        // 2. Opening web sees no pre-existing browser session (rather than riding desktop's bound session).
        expect(
          await auth.api.getSession({ headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }) }),
        ).toBeNull()

        // 3. Web completes its own OIDC sign-in and binds its session to Device A.
        await signInWeb(jar)
        const webSession = await auth.api.getSession({
          headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }),
        })
        expect(webSession?.session.id).toBeTruthy()
        expect(webSession!.session.id).not.toBe(desktopSession!.session.id)
        expect(await linkSessionToDevice(db, webSession!.session.id, 'device-web', webSession!.user.id)).toEqual({
          status: 'bound',
        })
      })
    })
  })
})
