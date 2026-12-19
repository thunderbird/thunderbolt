/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mock } from 'bun:test'
import * as authUtils from '@/auth/utils'
import * as waitlistUtils from '@/waitlist/utils'
import * as settingsModule from '@/config/settings'
import { createTestSettings } from '@/test-utils/settings'

// createAuth transitively imports email-sending functions at the module level.
// Until createAuth accepts these as injectable dependencies, we mock them here
// to prevent real emails from being sent during tests.
mock.module('@/auth/utils', () => ({
  ...authUtils,
  sendSignInEmail: mock(() => Promise.resolve()),
}))

mock.module('@/waitlist/utils', () => ({
  ...waitlistUtils,
  sendWaitlistNotReadyEmail: mock(() => Promise.resolve()),
  sendWaitlistJoinedEmail: mock(() => Promise.resolve()),
  sendWaitlistReminderEmail: mock(() => Promise.resolve()),
}))

import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { inflateRawSync } from 'node:zlib'
import * as samlify from 'samlify'
import { generateTestCerts, getTestCerts } from '../../../e2e/saml-test-certs'
import { getSharedIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { account, user } from '@/db/auth-schema'
import { and, eq } from 'drizzle-orm'
import { createSessionCookie } from '@/test-utils/session-cookie'
import { auditEvent, identityConnection, membershipSource, orgDomain, ssoProvider } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createBetterAuthPlugin } from '@/auth/elysia-plugin'
import { createSsoDesktopCallbackRoutes, desktopCallbackPath } from '@/auth/sso-desktop-callback'
import { linkSessionToDevice } from '@/dal/sessions'
import { createSsoConnection, ensureEnvSsoConnection, updateSsoConnection } from '@/identity/sso-connections'

const realFetch = (globalThis as Record<string, unknown>).__originalFetch as typeof fetch

/** Save and restore globalThis.fetch around a test body. */
const withRealFetch = async (fn: () => Promise<void>) => {
  const savedFetch = globalThis.fetch
  globalThis.fetch = realFetch

  try {
    await fn()
  } finally {
    globalThis.fetch = savedFetch
  }
}

/** Base settings for SAML tests */
const baseSettings = createTestSettings({
  logLevel: 'ERROR',
  posthogHost: '',
  authMode: 'saml',
  samlEntryPoint: 'http://fake-idp.example.com/saml/sso',
  samlEntityId: 'fake-saml-sp',
  samlIdpIssuer: 'http://fake-idp.example.com',
  samlCert:
    'MIICpDCCAYwCCQDU+pQ4pHgSpDANBgkqhkiG9w0BAQsFADAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwHhcNMjQwMTAxMDAwMDAwWhcNMjUwMTAxMDAwMDAwWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC7o4QFMSok',
})

describe('SAML Integration', () => {
  let db: IsolatedTestDb['db']
  let getSettingsSpy: ReturnType<typeof spyOn>

  // SSO mode runs Better Auth in native transactions, which commit through the shared
  // BEGIN/ROLLBACK harness, so this suite uses the isolated instance and unique rows.
  beforeAll(async () => {
    db = (await getSharedIsolatedTestDb()).db
  })

  afterEach(() => {
    getSettingsSpy?.mockRestore()
  })

  describe('SAML sign-in endpoint', () => {
    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue(baseSettings)
      await ensureEnvSsoConnection(db, baseSettings)
    })

    it('should return a redirect URL pointing to the SAML IdP', async () => {
      await withRealFetch(async () => {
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
        expect(body.url).toContain('fake-idp.example.com')
        expect(body.url).toContain('SAMLRequest')
      })
    })

    it('should include SP entity ID and ACS URL in the SAMLRequest', async () => {
      await withRealFetch(async () => {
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
        const samlRequestEncoded = url.searchParams.get('SAMLRequest')
        expect(samlRequestEncoded).toBeTruthy()

        // SAMLRequest is deflate-compressed + base64-encoded; decode to inspect XML
        const xml = inflateRawSync(Buffer.from(samlRequestEncoded!, 'base64')).toString()

        expect(xml).toContain('fake-saml-sp') // SP entity ID
        expect(xml).toContain('/v1/api/auth/sso/saml2/sp/acs/sso') // ACS URL
      })
    })

    it('should reject sign-in with unknown providerId', async () => {
      await withRealFetch(async () => {
        const { createAuth } = await import('./auth')
        const auth = createAuth(db)
        const app = new Elysia({ prefix: '/v1' }).mount(auth.handler)

        const res = await app.handle(
          new Request('http://localhost/v1/api/auth/sign-in/sso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId: 'unknown-provider',
              callbackURL: 'http://localhost:1420/',
            }),
          }),
        )

        expect(res.ok).toBe(false)
      })
    })
  })

  describe('linking a SAML sign-in to an existing account', () => {
    const callbackURL = 'http://localhost:1420/'
    let idpCert: string
    let idp: ReturnType<typeof samlify.IdentityProvider>

    beforeAll(() => {
      const keys = getTestCerts()
      idpCert = keys.certSingleLine
      idp = samlify.IdentityProvider({
        entityID: baseSettings.samlIdpIssuer,
        signingCert: keys.cert,
        privateKey: keys.privateKey,
        singleSignOnService: [
          { Binding: samlify.Constants.namespace.binding.redirect, Location: baseSettings.samlEntryPoint },
        ],
      })
    })

    beforeEach(async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({ ...baseSettings, samlCert: idpCert })
      await ensureEnvSsoConnection(db, { ...baseSettings, samlCert: idpCert })
    })

    /**
     * Start a SAML login in a fresh browser and sign the response for `email`. An unsolicited response
     * has no `InResponseTo`, as when the login starts from the IdP dashboard.
     */
    const startLogin = async (
      email: string,
      {
        unsolicited = false,
        assertionOnly = false,
        startHeaders = {},
        providerId = 'sso',
        identityProvider = idp,
      }: {
        unsolicited?: boolean
        assertionOnly?: boolean
        startHeaders?: Record<string, string>
        providerId?: string
        identityProvider?: typeof idp
      } = {},
    ) => {
      const { createAuth } = await import('./auth')
      const app = new Elysia({ prefix: '/v1' }).mount(createAuth(db).handler)
      const start = await app.handle(
        new Request('http://localhost/v1/api/auth/sign-in/sso', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...startHeaders },
          body: JSON.stringify({ providerId, callbackURL }),
        }),
      )
      const idpRedirect = new URL(((await start.json()) as { url: string }).url)
      const setCookies = start.headers.getSetCookie()
      const cookie = setCookies.map((entry) => entry.split(';')[0]).join('; ')
      const authnRequest = inflateRawSync(
        Buffer.from(idpRedirect.searchParams.get('SAMLRequest') ?? '', 'base64'),
      ).toString()
      const requestId = authnRequest.match(/ ID="([^"]+)"/)?.[1] ?? ''
      const acsUrl = authnRequest.match(/AssertionConsumerServiceURL="([^"]+)"/)?.[1] ?? ''

      // samlify signs only the assertion for an SP that wants assertions signed, else the whole Response.
      const sp = samlify.ServiceProvider({
        entityID: baseSettings.samlEntityId,
        wantAssertionsSigned: assertionOnly,
        assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acsUrl }],
      })
      const { context: samlResponse } = await identityProvider.createLoginResponse(
        sp,
        { extract: unsolicited ? {} : { request: { id: requestId } } },
        'post',
        { email },
      )
      return {
        app,
        acsUrl,
        setCookies,
        cookie,
        relayState: idpRedirect.searchParams.get('RelayState') ?? '',
        samlResponse,
      }
    }

    type Login = Awaited<ReturnType<typeof startLogin>>

    /** Submit a signed response to the ACS, optionally with a Cookie header. */
    const postToAcs = (login: Login, { cookie, relayState }: { cookie?: string; relayState?: string }) => {
      const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' })
      const form = new URLSearchParams({ SAMLResponse: login.samlResponse })
      if (cookie) {
        headers.set('Cookie', cookie)
      }
      if (relayState) {
        form.set('RelayState', relayState)
      }
      return login.app.handle(new Request(login.acsUrl, { method: 'POST', headers, body: form }))
    }

    /** Complete a SAML login in one browser. Unsolicited responses have no RelayState or cookie. */
    const signInThroughIdp = async (email: string, { unsolicited = false } = {}) => {
      const login = await startLogin(email, { unsolicited })
      const acs = await postToAcs(login, unsolicited ? {} : login)
      return acs.headers.get('location')
    }

    /** Build one browser's Cookie header after sequential logins, replacing earlier cookies with the same name. */
    const cookieJar = (...logins: Login[]) =>
      [
        ...new Map(
          logins.flatMap((login) =>
            login.setCookies.map((entry) => entry.split(';')[0].split('=') as [string, string]),
          ),
        ),
      ]
        .map(([name, value]) => `${name}=${value}`)
        .join('; ')

    const setsSession = (response: Response) =>
      response.headers.getSetCookie().some((entry) => entry.includes('session_token=') && !entry.includes('Max-Age=0'))

    const ssoAccountCount = (userId: string) =>
      db.$count(account, and(eq(account.userId, userId), eq(account.providerId, 'sso')))

    /** Verify the email's domain and claim it for a connection (the env one by default), so its IdP may link that domain's users. */
    const claimEmailDomain = async (email: string, connectionId = 'sso') =>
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

    // A claimed domain refuses email-code sign-in, so a test's claim must not outlive it.
    afterEach(async () => {
      await db.delete(orgDomain)
    })

    const existingUser = async () => {
      const { createAuth } = await import('./auth')
      const auth = createAuth(db)
      const cookie = await createSessionCookie(auth, db)
      return (await auth.api.getSession({ headers: new Headers({ Cookie: cookie }) }))!.user
    }

    it('signs an existing email-OTP user in and links the IdP identity to them', async () => {
      const existing = await existingUser()
      await claimEmailDomain(existing.email)

      expect(await signInThroughIdp(existing.email)).toBe(callbackURL)
      expect(await ssoAccountCount(existing.id)).toBe(1)
    })

    it('control: sends a local account on an unclaimed domain to review, unlinked', async () => {
      const email = `unverified-${crypto.randomUUID()}@unclaimed.example`
      const [local] = await db
        .insert(user)
        .values({ id: crypto.randomUUID(), name: 'Unverified', email, emailVerified: false })
        .returning()

      expect(await signInThroughIdp(email)).toContain('error=LINK_REVIEW_PENDING')
      expect(await ssoAccountCount(local.id)).toBe(0)
    })

    it('refuses a new identity on a connection that does not claim the email domain another one does', async () => {
      const providerId = `other-${crypto.randomUUID()}`
      const connectionId = await createSsoConnection(db, {
        name: `Other ${providerId}`,
        providerId,
        protocol: {
          saml: {
            entityId: baseSettings.samlEntityId,
            entryPoint: baseSettings.samlEntryPoint,
            cert: idpCert,
            idpIssuer: baseSettings.samlIdpIssuer,
          },
        },
      })
      const email = `ada-${crypto.randomUUID()}@claimed.example`
      await claimEmailDomain(email, connectionId)
      try {
        expect(await signInThroughIdp(email)).toContain('error=SSO_DOMAIN_CLAIMED_ELSEWHERE')
        expect(await db.$count(user, eq(user.email, email))).toBe(0)
      } finally {
        await db.delete(orgDomain)
        await db.delete(identityConnection).where(eq(identityConnection.id, connectionId))
        await db.delete(ssoProvider).where(eq(ssoProvider.providerId, providerId))
      }
    })

    const signInEvents = (userId: string) =>
      db
        .select()
        .from(auditEvent)
        .where(and(eq(auditEvent.action, 'auth.sign_in'), eq(auditEvent.actorId, userId)))

    it('audits a SAML sign-in, and a refused one by its error code with no user', async () => {
      const existing = await existingUser()
      await claimEmailDomain(existing.email)
      await signInThroughIdp(existing.email)

      // Creating the existing user also writes an email-code sign-in. SQL row order is unspecified.
      const successes = (await signInEvents(existing.id)).filter(
        (event) => event.outcome === 'success' && event.connectionId === 'sso',
      )
      expect(successes).toHaveLength(1)
      const [success] = successes
      expect(success).toMatchObject({ connectionId: 'sso', metadata: { method: 'saml' } })
      expect((success.metadata as { sessionId?: string }).sessionId).toBeString()

      const attacker = await attackerLogin()
      const before = new Date()
      await postToAcs(attacker, { relayState: attacker.relayState })
      const failures = await db
        .select()
        .from(auditEvent)
        .where(and(eq(auditEvent.action, 'auth.sign_in'), eq(auditEvent.reason, 'unsolicited_response')))
      expect(failures.filter((event) => event.occurredAt >= before)).toMatchObject([
        { outcome: 'failure', actorId: null, connectionId: 'sso', metadata: { method: 'saml' } },
      ])
    })

    it('never links the user signed in to the browser, as on a shared machine', async () => {
      const { createAuth } = await import('./auth')
      const auth = createAuth(db)
      const sessionCookie = await createSessionCookie(auth, db)
      const existing = (await auth.api.getSession({ headers: new Headers({ Cookie: sessionCookie }) }))!.user
      const idpEmail = `someone-else-${crypto.randomUUID()}@example.com`

      const login = await startLogin(idpEmail, { startHeaders: { Cookie: sessionCookie } })
      const acs = await postToAcs(login, { cookie: `${sessionCookie}; ${login.cookie}`, relayState: login.relayState })

      expect(acs.headers.get('location')).toBe(callbackURL)
      expect(await ssoAccountCount(existing.id)).toBe(0)
      expect(await db.$count(user, eq(user.email, idpEmail))).toBe(1)
    })

    it('keeps signing a member in through a connection whose certificate an admin replaced, with no relinking', async () => {
      const providerId = `rotating-${crypto.randomUUID()}`
      const next = generateTestCerts()
      const nextIdp = samlify.IdentityProvider({
        entityID: baseSettings.samlIdpIssuer,
        signingCert: next.cert,
        privateKey: next.privateKey,
        singleSignOnService: [
          { Binding: samlify.Constants.namespace.binding.redirect, Location: baseSettings.samlEntryPoint },
        ],
      })
      const connectionId = await createSsoConnection(db, {
        name: `Rotating ${providerId}`,
        providerId,
        protocol: {
          saml: {
            entityId: baseSettings.samlEntityId,
            entryPoint: baseSettings.samlEntryPoint,
            cert: idpCert,
            idpIssuer: baseSettings.samlIdpIssuer,
          },
        },
      })
      const existing = await existingUser()
      await claimEmailDomain(existing.email, connectionId)
      const signIn = async (identityProvider: typeof idp) => {
        const login = await startLogin(existing.email, { providerId, identityProvider })
        return (await postToAcs(login, login)).headers.get('location')
      }
      const accounts = () =>
        db.$count(account, and(eq(account.userId, existing.id), eq(account.providerId, providerId)))
      try {
        expect(await signIn(idp)).toBe(callbackURL)
        expect(await accounts()).toBe(1)

        await updateSsoConnection(db, {
          identityConnectionId: connectionId,
          saml: { cert: next.certSingleLine },
          actorId: existing.id,
          isTrustedOrigin: () => false,
        })

        expect(await signIn(idp)).not.toBe(callbackURL)
        expect(await signIn(nextIdp)).toBe(callbackURL)
        expect(await accounts()).toBe(1)
      } finally {
        // The suites share this database, and a second connection changes what the login screen offers.
        await db.delete(account).where(eq(account.providerId, providerId))
        await db.delete(membershipSource).where(eq(membershipSource.identityConnectionId, connectionId))
        await db.delete(identityConnection).where(eq(identityConnection.id, connectionId))
        await db.delete(ssoProvider).where(eq(ssoProvider.providerId, providerId))
      }
    })

    const attackerLogin = () => startLogin(`attacker-${crypto.randomUUID()}@example.com`)

    describe('response from a login another browser started', () => {
      it('is refused in a victim browser holding no cookie', async () => {
        const attacker = await attackerLogin()

        const acs = await postToAcs(attacker, { relayState: attacker.relayState })

        expect(acs.headers.get('location')).toBe(`${baseSettings.appUrl}/?error=unsolicited_response`)
        expect(setsSession(acs)).toBe(false)
      })

      it('is refused in a victim browser that has its own login under way, which still completes', async () => {
        const victimEmail = `victim-${crypto.randomUUID()}@example.com`
        const victim = await startLogin(victimEmail)
        const attacker = await attackerLogin()

        const forged = await postToAcs(attacker, { cookie: victim.cookie, relayState: attacker.relayState })
        expect(forged.headers.get('location')).toContain('error=unsolicited_response')
        expect(setsSession(forged)).toBe(false)

        const own = await postToAcs(victim, victim)
        expect(own.headers.get('location')).toBe(callbackURL)
        expect(setsSession(own)).toBe(true)
      })

      it('is refused with its RelayState stripped, though its InResponseTo is still valid', async () => {
        const attacker = await attackerLogin()

        const acs = await postToAcs(attacker, {})

        expect(acs.headers.get('location')).toContain('error=unsolicited_response')
        expect(setsSession(acs)).toBe(false)
      })
    })

    describe('when IdP-initiated login is enabled', () => {
      beforeEach(() => {
        getSettingsSpy.mockReturnValue({ ...baseSettings, samlCert: idpCert, samlAllowIdpInitiated: true })
      })

      it('still refuses a response whose RelayState this browser holds no cookie for', async () => {
        const attacker = await attackerLogin()

        const acs = await postToAcs(attacker, { relayState: attacker.relayState })

        expect(acs.headers.get('location')).toContain('error=unsolicited_response')
        expect(setsSession(acs)).toBe(false)
      })

      it('signs in a response that started in this browser and was signed on the assertion only', async () => {
        const login = await startLogin(`assertion-${crypto.randomUUID()}@example.com`, { assertionOnly: true })

        expect(setsSession(await postToAcs(login, login))).toBe(true)
      })

      // The opt-in accepts responses without RelayState, including stripped SP responses. These tests
      // record that residual login-CSRF risk.
      it("accepts another browser's response with RelayState stripped, the opt-in's risk", async () => {
        const attacker = await attackerLogin()

        expect(setsSession(await postToAcs(attacker, {}))).toBe(true)
      })

      it('accepts an assertion-only response with RelayState and the Response InResponseTo stripped', async () => {
        const attacker = await startLogin(`attacker-${crypto.randomUUID()}@example.com`, { assertionOnly: true })
        const xml = Buffer.from(attacker.samlResponse, 'base64').toString()
        const edited = xml.replace(/(<samlp:Response[^>]*?) InResponseTo="[^"]*"/, '$1')
        expect(edited).not.toBe(xml)

        const acs = await postToAcs({ ...attacker, samlResponse: Buffer.from(edited).toString('base64') }, {})

        expect(setsSession(acs)).toBe(true)
      })
    })

    it('completes both logins a browser started in two tabs', async () => {
      const first = await startLogin(`tab-one-${crypto.randomUUID()}@example.com`)
      const second = await startLogin(`tab-two-${crypto.randomUUID()}@example.com`)
      const browser = cookieJar(first, second)

      const firstAcs = await postToAcs(first, { cookie: browser, relayState: first.relayState })
      const secondAcs = await postToAcs(second, { cookie: browser, relayState: second.relayState })

      expect(firstAcs.headers.get('location')).toBe(callbackURL)
      expect(setsSession(firstAcs)).toBe(true)
      expect(secondAcs.headers.get('location')).toBe(callbackURL)
      expect(setsSession(secondAcs)).toBe(true)
    })

    it('refuses a response replayed in the browser that already used it', async () => {
      const login = await startLogin(`replay-${crypto.randomUUID()}@example.com`)
      expect(setsSession(await postToAcs(login, login))).toBe(true)

      const replay = await postToAcs(login, login)

      expect(replay.headers.get('location')).toContain('error=')
      expect(setsSession(replay)).toBe(false)
    })

    describe('login cookie', () => {
      const useHttps = () =>
        getSettingsSpy.mockReturnValue({ ...baseSettings, samlCert: idpCert, betterAuthUrl: 'https://api.example.com' })
      const loginCookie = (login: Login) =>
        login.setCookies.find((entry) => entry.includes(`thunderbolt_saml_login_${login.relayState}=`))

      it('is a host-only __Host- cookie that reaches the cross-site ACS POST over HTTPS', async () => {
        useHttps()
        const login = await startLogin('cookie@example.com')
        const cookie = loginCookie(login)

        expect(cookie).toStartWith(`__Host-thunderbolt_saml_login_${login.relayState}=`)
        expect(cookie).toContain('Path=/')
        expect(cookie).toContain('Secure')
        expect(cookie).toContain('SameSite=None')
        expect(cookie).toContain('HttpOnly')
        expect(cookie).toContain('Max-Age=300')
        expect(cookie).not.toContain('Domain')
      })

      it('completes an HTTPS login whose browser returns the __Host- cookie', async () => {
        useHttps()
        const login = await startLogin(`https-${crypto.randomUUID()}@example.com`)

        expect(setsSession(await postToAcs(login, login))).toBe(true)
      })

      it('refuses over HTTPS the unprefixed names a sibling subdomain could plant', async () => {
        useHttps()
        const attacker = await attackerLogin()
        const planted = [
          `thunderbolt_saml_login_${attacker.relayState}=1`,
          `__Secure-thunderbolt_saml_login_${attacker.relayState}=1`,
          `__Secure-better-auth.thunderbolt_saml_login_${attacker.relayState}=1`,
        ].join('; ')

        const acs = await postToAcs(attacker, { cookie: planted, relayState: attacker.relayState })

        expect(acs.headers.get('location')).toContain('error=unsolicited_response')
        expect(setsSession(acs)).toBe(false)
      })

      it('is a host-only Lax cookie over plain HTTP, where browsers drop SameSite=None', async () => {
        const login = await startLogin('cookie@example.com')
        const cookie = loginCookie(login)

        expect(cookie).toStartWith(`thunderbolt_saml_login_${login.relayState}=`)
        expect(cookie).toContain('SameSite=Lax')
        expect(cookie).toContain('Max-Age=300')
        expect(cookie).not.toContain('Domain')
      })

      it("leaves Better Auth's own relay_state cookie at its defaults", async () => {
        const login = await startLogin('cookie@example.com')

        expect(login.setCookies.find((entry) => entry.startsWith('better-auth.relay_state='))).toContain('Max-Age=300')
      })
    })

    describe('response with no matching login request', () => {
      afterEach(async () => {
        await db.delete(ssoProvider)
      })

      it('is refused by default', async () => {
        const existing = await existingUser()

        const location = await signInThroughIdp(existing.email, { unsolicited: true })

        expect(location).toStartWith(baseSettings.appUrl)
        expect(location).toContain('error=unsolicited_response')
        expect(await ssoAccountCount(existing.id)).toBe(0)
      })

      it('is accepted when SAML_ALLOW_IDP_INITIATED is on', async () => {
        const existing = await existingUser()
        await claimEmailDomain(existing.email)
        getSettingsSpy.mockReturnValue({ ...baseSettings, samlCert: idpCert, samlAllowIdpInitiated: true })

        expect(await signInThroughIdp(existing.email, { unsolicited: true })).toBe(baseSettings.appUrl)
        expect(await ssoAccountCount(existing.id)).toBe(1)
      })

      it('is refused through a provider row stored in the database', async () => {
        getSettingsSpy.mockReturnValue({ ...baseSettings, samlCert: idpCert, samlAllowIdpInitiated: true })
        const existing = await existingUser()
        const storedProviderId = 'stored-idp'
        // An earlier self-registration could store a row signed with a certificate its owner holds.
        await db.insert(ssoProvider).values({
          id: crypto.randomUUID(),
          providerId: storedProviderId,
          issuer: baseSettings.samlIdpIssuer,
          domain: 'stored-idp.test',
          samlConfig: JSON.stringify({
            issuer: baseSettings.samlEntityId,
            entryPoint: baseSettings.samlEntryPoint,
            cert: idpCert,
            idpMetadata: { entityID: baseSettings.samlIdpIssuer },
          }),
        })

        const { createAuth } = await import('./auth')
        const app = new Elysia({ prefix: '/v1' }).mount(createAuth(db).handler)
        const acsUrl = `http://localhost/v1/api/auth/sso/saml2/sp/acs/${storedProviderId}`
        const sp = samlify.ServiceProvider({
          entityID: baseSettings.samlEntityId,
          assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acsUrl }],
        })
        const { context: samlResponse } = await idp.createLoginResponse(sp, { extract: {} }, 'post', {
          email: existing.email,
        })

        const res = await app.handle(
          new Request(acsUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ SAMLResponse: samlResponse }),
          }),
        )

        expect(res.status).toBe(403)
        expect(
          await db.$count(account, and(eq(account.userId, existing.id), eq(account.providerId, storedProviderId))),
        ).toBe(0)
      })
    })
  })

  describe('SAML configuration validation', () => {
    it('should throw when SAML_ENTRY_POINT is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        samlEntryPoint: '',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('SAML_ENTRY_POINT')
    })

    it('should throw when SAML_CERT is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        samlCert: '',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('SAML_CERT')
    })

    it('should throw when SAML_ENTITY_ID is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        samlEntityId: '',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('SAML_ENTITY_ID')
    })

    it('should throw when SAML_IDP_ISSUER is missing', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        samlIdpIssuer: '',
      })

      const { createAuth } = await import('./auth')
      expect(() => createAuth(db)).toThrow('SAML_IDP_ISSUER')
    })
  })

  describe('SSO endpoint unavailable in consumer mode', () => {
    it('should reject SSO sign-in when AUTH_MODE=consumer', async () => {
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue({
        ...baseSettings,
        authMode: 'consumer' as const,
        samlEntryPoint: '',
        samlEntityId: '',
        samlIdpIssuer: '',
        samlCert: '',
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
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue(baseSettings)
      await ensureEnvSsoConnection(db, baseSettings)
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
            samlConfig: {
              entryPoint: 'https://attacker.test/saml/sso',
              cert: 'attacker-cert',
              callbackUrl: 'http://localhost/v1/api/auth/sso/saml2/sp/acs/attacker-idp',
              idpMetadata: { entityID: 'https://attacker.test' },
              spMetadata: {},
            },
          }),
        }),
      )

      expect(res.status).toBe(403)
      expect(await db.$count(ssoProvider, eq(ssoProvider.providerId, 'attacker-idp'))).toBe(0)
    })

    it('serves SP metadata only for the configured provider', async () => {
      const { createAuth } = await import('./auth')
      const app = new Elysia({ prefix: '/v1' }).mount(createAuth(db).handler)
      const metadataFor = (providerId: string) =>
        app.handle(new Request(`http://localhost/v1/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`))

      expect((await metadataFor('stored-idp')).status).toBe(403)
      expect((await metadataFor('sso')).status).toBe(200)
    })
  })

  // GH #1526: desktop SAML sign-in runs in the system browser alongside the web client.
  // Mounting through `createBetterAuthPlugin` + `createSsoDesktopCallbackRoutes` exercises
  // the real ACS form POST + `isolateDesktopSsoSessionCookie` rewrite end-to-end.
  describe('desktop and web SAML session isolation (GH #1526)', () => {
    const backendOrigin = 'http://localhost:8000'
    const webCallbackUrl = 'http://localhost:1420/'
    const desktopClientState = 's'.repeat(43)
    let idpCert: string
    let idp: ReturnType<typeof samlify.IdentityProvider>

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

    beforeAll(() => {
      const keys = getTestCerts()
      idpCert = keys.certSingleLine
      idp = samlify.IdentityProvider({
        entityID: baseSettings.samlIdpIssuer,
        signingCert: keys.cert,
        privateKey: keys.privateKey,
        singleSignOnService: [
          { Binding: samlify.Constants.namespace.binding.redirect, Location: baseSettings.samlEntryPoint },
        ],
      })
    })

    beforeEach(async () => {
      const samlSettings = { ...baseSettings, betterAuthUrl: backendOrigin, samlCert: idpCert }
      getSettingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue(samlSettings)
      await ensureEnvSsoConnection(db, samlSettings)
    })

    const buildSignedSamlResponse = async (idpRedirect: URL, email: string) => {
      const authnRequest = inflateRawSync(
        Buffer.from(idpRedirect.searchParams.get('SAMLRequest') ?? '', 'base64'),
      ).toString()
      const requestId = authnRequest.match(/ ID="([^"]+)"/)?.[1] ?? ''
      const acsUrl = authnRequest.match(/AssertionConsumerServiceURL="([^"]+)"/)?.[1] ?? ''
      const sp = samlify.ServiceProvider({
        entityID: baseSettings.samlEntityId,
        wantAssertionsSigned: false,
        assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acsUrl }],
      })
      const { context: samlResponse } = await idp.createLoginResponse(
        sp,
        { extract: { request: { id: requestId } } },
        'post',
        { email },
      )
      return { acsUrl, relayState: idpRedirect.searchParams.get('RelayState') ?? '', samlResponse }
    }

    const createDualClientHarness = () => {
      const { plugin, auth } = createBetterAuthPlugin(db)
      const app = new Elysia({ prefix: '/v1' }).use(plugin)
      const internalFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input.toString(), init)
        return app.handle(request)
      }) as typeof fetch
      app.use(createSsoDesktopCallbackRoutes(settingsModule.getSettings(), internalFetch))

      const postAcs = (
        jar: ReturnType<typeof createBrowserJar>,
        { acsUrl, relayState, samlResponse }: { acsUrl: string; relayState: string; samlResponse: string },
      ) => {
        const acsPath = new URL(acsUrl).pathname
        const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' })
        const cookie = jar.headerFor(acsPath)
        if (cookie) {
          headers.set('Cookie', cookie)
        }
        const form = new URLSearchParams({ SAMLResponse: samlResponse, RelayState: relayState })
        return app.handle(new Request(acsUrl, { method: 'POST', headers, body: form }))
      }

      const signInWeb = async (jar: ReturnType<typeof createBrowserJar>, email: string) => {
        const startPath = '/v1/api/auth/sign-in/sso'
        const start = await app.handle(
          new Request(`${backendOrigin}${startPath}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(jar.headerFor(startPath) ? { Cookie: jar.headerFor(startPath) } : {}),
            },
            body: JSON.stringify({ providerId: 'sso', callbackURL: webCallbackUrl }),
          }),
        )
        expect(start.ok).toBe(true)
        jar.apply(start)

        const idpRedirect = new URL(((await start.json()) as { url: string }).url)
        const acs = await postAcs(jar, await buildSignedSamlResponse(idpRedirect, email))
        expect(acs.status).toBe(302)
        expect(acs.headers.get('location')).toBe(webCallbackUrl)
        jar.apply(acs)
      }

      const signInDesktop = async (jar: ReturnType<typeof createBrowserJar>, email: string) => {
        const initiatePath = '/v1/api/auth/sso/desktop-initiate'
        const initiate = await app.handle(
          new Request(
            `${backendOrigin}${initiatePath}?loopback_port=17421&client_state=${desktopClientState}&provider_id=sso`,
            { headers: jar.headerFor(initiatePath) ? { Cookie: jar.headerFor(initiatePath) } : {} },
          ),
        )
        expect(initiate.status).toBe(302)
        jar.apply(initiate)

        const idpRedirect = new URL(initiate.headers.get('location')!)
        const acs = await postAcs(jar, await buildSignedSamlResponse(idpRedirect, email))
        expect(acs.status).toBe(302)
        // Must never set or overwrite the browser's Path=/ session cookie.
        expect(acs.headers.getSetCookie().some((c) => c.includes('better-auth.session_token'))).toBe(false)
        jar.apply(acs)

        const desktopCallbackUrl = new URL(acs.headers.get('location')!)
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

      return { app, auth, signInWeb, signInDesktop }
    }

    it('preserves the web session and device binding when desktop signs in through SAML in the same browser', async () => {
      await withRealFetch(async () => {
        const email = `saml-web-then-desktop-${crypto.randomUUID()}@example.com`
        const { app, auth, signInWeb, signInDesktop } = createDualClientHarness()
        const jar = createBrowserJar()

        await signInWeb(jar, email)
        const webCookieBefore = jar.get('better-auth.session_token')
        expect(webCookieBefore).toBeTruthy()

        const webSessionBefore = await auth.api.getSession({
          headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }),
        })
        expect(webSessionBefore?.session.id).toBeTruthy()
        expect(
          await linkSessionToDevice(db, webSessionBefore!.session.id, 'device-web', webSessionBefore!.user.id),
        ).toEqual({ status: 'bound' })

        const desktopBearer = await signInDesktop(jar, email)
        expect(jar.get('better-auth.session_token')).toBe(webCookieBefore)
        expect(jar.get('thunderbolt_desktop_sso_session', desktopCallbackPath)).toBeUndefined()

        const desktopSession = await auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }),
        })
        expect(desktopSession?.session.id).toBeTruthy()
        expect(desktopSession!.session.id).not.toBe(webSessionBefore!.session.id)
        expect(
          await linkSessionToDevice(db, desktopSession!.session.id, 'device-desktop', desktopSession!.user.id),
        ).toEqual({ status: 'bound' })

        const webSessionAfter = await auth.api.getSession({
          headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }),
        })
        expect(webSessionAfter?.session.id).toBe(webSessionBefore!.session.id)
        expect((webSessionAfter?.session as { deviceId?: string | null }).deviceId).toBe('device-web')

        const desktopSessionAfter = await auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }),
        })
        expect((desktopSessionAfter?.session as { deviceId?: string | null }).deviceId).toBe('device-desktop')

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

    it('leaves no browser session cookie after desktop SAML sign-in first, so web mints its own session', async () => {
      await withRealFetch(async () => {
        const email = `saml-desktop-then-web-${crypto.randomUUID()}@example.com`
        const { auth, signInWeb, signInDesktop } = createDualClientHarness()
        const jar = createBrowserJar()

        const desktopBearer = await signInDesktop(jar, email)
        expect(jar.get('better-auth.session_token')).toBeUndefined()
        expect(jar.get('thunderbolt_desktop_sso_session', desktopCallbackPath)).toBeUndefined()

        const desktopSession = await auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${desktopBearer}` }),
        })
        expect(desktopSession?.session.id).toBeTruthy()
        expect(
          await linkSessionToDevice(db, desktopSession!.session.id, 'device-desktop', desktopSession!.user.id),
        ).toEqual({ status: 'bound' })

        expect(
          await auth.api.getSession({ headers: new Headers({ Cookie: jar.headerFor('/v1/api/auth/get-session') }) }),
        ).toBeNull()

        await signInWeb(jar, email)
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
