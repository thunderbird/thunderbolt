/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import {
  auditEvent,
  identityConnection,
  membershipSource,
  orgDomain,
  orgMembership,
  ssoProvider,
  user,
} from '@/db/schema'
import { createAuth } from '@/auth/auth'
import { createTestDb } from '@/test-utils/db'
import { createPostgresTestDb, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import { createTestSettings } from '@/test-utils/settings'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { getCurrentOrganizationId } from './current-organization'
import { createScimConnection } from './scim/connections'
import {
  createSsoConnection,
  discoverSsoConnections,
  ensureEnvSsoConnection,
  envSsoConnectionId,
  envSsoProviderId,
  requiresScimRecord,
  retireSsoConnection,
} from './sso-connections'

const oidcSettings = createTestSettings({
  authMode: 'oidc',
  oidcIssuer: 'https://entra.test',
  oidcClientId: 'thunderbolt',
  oidcClientSecret: 'first-secret',
})

const samlSettings = createTestSettings({
  authMode: 'saml',
  samlEntryPoint: 'https://idp.test/saml/sso',
  samlEntityId: 'thunderbolt-sp',
  samlIdpIssuer: 'https://idp.test',
  samlCert: 'cert',
})

const oidcProtocol = (issuer: string) => ({ oidc: { issuer, clientId: 'thunderbolt', clientSecret: 'secret' } })

describe('SSO connections', () => {
  const orgId = getCurrentOrganizationId()
  let db: typeof DbType
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    // The shared database may hold the env connection from another suite; start without one.
    await db.delete(membershipSource).where(eq(membershipSource.identityConnectionId, envSsoConnectionId))
    await db.delete(identityConnection)
    await db.delete(ssoProvider)
  })

  afterEach(async () => {
    await cleanup()
  })

  const envProvider = async () => {
    const [row] = await db.select().from(ssoProvider).where(eq(ssoProvider.providerId, envSsoProviderId))
    return row
  }

  describe('ensureEnvSsoConnection', () => {
    it('writes nothing outside SSO mode', async () => {
      await ensureEnvSsoConnection(db, createTestSettings({ authMode: 'consumer' }))

      expect(await db.select().from(ssoProvider)).toEqual([])
      expect(await db.select().from(identityConnection)).toEqual([])
    })

    it('writes the env OIDC provider and its connection, and is a no-op on the next boot', async () => {
      await ensureEnvSsoConnection(db, oidcSettings)
      await ensureEnvSsoConnection(db, oidcSettings)

      const provider = await envProvider()
      expect(provider.issuer).toBe('https://entra.test')
      expect(JSON.parse(provider.oidcConfig!)).toMatchObject({ clientId: 'thunderbolt', clientSecret: 'first-secret' })
      expect(await db.select().from(identityConnection)).toEqual([
        expect.objectContaining({ id: envSsoConnectionId, ssoProviderId: provider.id, scimConnectionId: null }),
      ])
    })

    it('applies an env change, such as a rotated client secret, at the next boot', async () => {
      await ensureEnvSsoConnection(db, oidcSettings)
      await ensureEnvSsoConnection(db, { ...oidcSettings, oidcClientSecret: 'rotated-secret' })

      expect(JSON.parse((await envProvider()).oidcConfig!).clientSecret).toBe('rotated-secret')
      const updates = await db.select().from(auditEvent).where(eq(auditEvent.action, 'connection.updated'))
      expect(updates).toMatchObject([
        {
          actorType: 'system',
          connectionId: envSsoConnectionId,
          metadata: { source: 'env', changedFields: ['oidcConfig.clientSecret'] },
        },
      ])
      expect(JSON.stringify(updates)).not.toContain('rotated-secret')
    })

    it('records no update for a boot that changes nothing', async () => {
      await ensureEnvSsoConnection(db, oidcSettings)
      await ensureEnvSsoConnection(db, oidcSettings)

      expect(await db.$count(auditEvent, eq(auditEvent.action, 'connection.updated'))).toBe(0)
    })

    it('writes the env SAML provider', async () => {
      await ensureEnvSsoConnection(db, samlSettings)

      const provider = await envProvider()
      expect(provider.issuer).toBe('thunderbolt-sp')
      expect(JSON.parse(provider.samlConfig!)).toMatchObject({
        entryPoint: 'https://idp.test/saml/sso',
        idpMetadata: { entityID: 'https://idp.test' },
      })
    })

    it('never touches a connection an admin created', async () => {
      const connectionId = await createSsoConnection(db, {
        name: 'Keycloak',
        providerId: 'keycloak',
        protocol: oidcProtocol('https://keycloak.test'),
      })
      const before = await db.select().from(ssoProvider).where(eq(ssoProvider.providerId, 'keycloak'))

      await ensureEnvSsoConnection(db, { ...oidcSettings, oidcClientSecret: 'rotated-secret' })

      expect(await db.select().from(ssoProvider).where(eq(ssoProvider.providerId, 'keycloak'))).toEqual(before)
      const [connection] = await db.select().from(identityConnection).where(eq(identityConnection.id, connectionId))
      expect(connection.name).toBe('Keycloak')
    })

    it('attributes sso sources from before connections to the env connection', async () => {
      const userId = crypto.randomUUID()
      await db.insert(user).values({ id: userId, name: 'Old', email: `old-${userId}@example.com` })
      const [membership] = await db.insert(orgMembership).values({ id: crypto.randomUUID(), orgId, userId }).returning()
      await db
        .insert(membershipSource)
        .values({ id: crypto.randomUUID(), orgId, membershipId: membership.id, kind: 'sso' })

      await ensureEnvSsoConnection(db, oidcSettings)

      const [source] = await db.select().from(membershipSource).where(eq(membershipSource.membershipId, membership.id))
      expect(source.identityConnectionId).toBe(envSsoConnectionId)
    })

    it('takes over a provider row a user registered under the reserved id', async () => {
      const ownerId = crypto.randomUUID()
      await db.insert(user).values({ id: ownerId, name: 'Owner', email: `owner-${ownerId}@example.com` })
      await db.insert(ssoProvider).values({
        id: crypto.randomUUID(),
        providerId: envSsoProviderId,
        issuer: 'https://attacker.test',
        domain: 'attacker.test',
        userId: ownerId,
      })

      await ensureEnvSsoConnection(db, oidcSettings)

      const provider = await envProvider()
      expect(provider).toMatchObject({ issuer: 'https://entra.test', userId: null })
    })

    it('survives replicas booting the upgrade at the same time', async () => {
      await Promise.all([ensureEnvSsoConnection(db, oidcSettings), ensureEnvSsoConnection(db, oidcSettings)])

      expect(await db.select().from(ssoProvider)).toHaveLength(1)
      expect(await db.select().from(identityConnection)).toEqual([
        expect.objectContaining({ id: envSsoConnectionId, ssoProviderId: envSsoProviderId }),
      ])
    })

    it('updates the provider row another replica inserted first', async () => {
      await db.insert(ssoProvider).values({
        id: envSsoProviderId,
        providerId: envSsoProviderId,
        issuer: 'https://stale.test',
        domain: '',
      })

      await ensureEnvSsoConnection(db, oidcSettings)

      expect((await envProvider()).issuer).toBe('https://entra.test')
    })

    it('refuses to boot when another connection already holds the env connection name', async () => {
      await db.insert(identityConnection).values({ id: crypto.randomUUID(), orgId, name: 'sso' })

      await expect(ensureEnvSsoConnection(db, oidcSettings)).rejects.toThrow()
    })

    it('throws when SSO mode is on and its env is incomplete', async () => {
      await expect(ensureEnvSsoConnection(db, { ...oidcSettings, oidcClientSecret: '' })).rejects.toThrow(
        'OIDC_CLIENT_SECRET',
      )
    })
  })

  describe('createSsoConnection', () => {
    it('refuses the reserved env id, a malformed id and an id already in use', async () => {
      const create = (providerId: string) =>
        createSsoConnection(db, { name: providerId, providerId, protocol: oidcProtocol('https://idp.test') })

      await expect(create(envSsoProviderId)).rejects.toThrow()
      await expect(create('Not An Id')).rejects.toThrow()
      await create('okta')
      await expect(create('okta')).rejects.toThrow()
    })

    it('attaches the SSO side, with its match claim, to an existing SCIM-only connection instead of creating one', async () => {
      const [scimOnly] = await db
        .insert(identityConnection)
        .values({ id: crypto.randomUUID(), orgId, name: 'Entra', scimConnectionId: 'scim-entra' })
        .returning()

      const connectionId = await createSsoConnection(db, {
        name: 'Entra',
        providerId: 'entra',
        protocol: oidcProtocol('https://entra.test'),
        matchClaim: 'oid',
        identityConnectionId: scimOnly.id,
      })

      expect(connectionId).toBe(scimOnly.id)
      expect(await db.select().from(identityConnection)).toEqual([
        expect.objectContaining({
          id: scimOnly.id,
          scimConnectionId: 'scim-entra',
          ssoProviderId: expect.any(String),
          matchClaim: 'oid',
        }),
      ])
      await expect(
        createSsoConnection(db, {
          name: 'Entra again',
          providerId: 'entra-again',
          protocol: oidcProtocol('https://entra.test'),
          identityConnectionId: scimOnly.id,
        }),
      ).rejects.toThrow()
    })
  })

  describe('requiresScimRecord', () => {
    it('is on only while the connection has an active SCIM side', () => {
      expect(requiresScimRecord({ scimConnectionId: null, status: 'active' })).toBe(false)
      expect(requiresScimRecord({ scimConnectionId: 'scim', status: 'active' })).toBe(true)
      expect(requiresScimRecord({ scimConnectionId: 'scim', status: 'scim_retiring' })).toBe(false)
      expect(requiresScimRecord({ scimConnectionId: 'scim', status: 'scim_retired' })).toBe(false)
    })
  })

  describe('discoverSsoConnections', () => {
    const claim = (domain: string, connectionId: string) =>
      db.insert(orgDomain).values({
        id: crypto.randomUUID(),
        orgId,
        domain,
        verificationToken: crypto.randomUUID(),
        claimedByConnectionId: connectionId,
      })

    it('offers the only connection whatever the email', async () => {
      await ensureEnvSsoConnection(db, oidcSettings)

      expect(await discoverSsoConnections(db)).toEqual([{ providerId: envSsoProviderId, name: 'SSO', vendor: null }])
      expect(await discoverSsoConnections(db, 'anyone@anywhere.test')).toEqual([
        { providerId: envSsoProviderId, name: 'SSO', vendor: null },
      ])
    })

    it('routes a claimed domain to its connection and offers every connection otherwise', async () => {
      await ensureEnvSsoConnection(db, oidcSettings)
      const keycloak = await createSsoConnection(db, {
        name: 'Keycloak',
        providerId: 'keycloak',
        protocol: oidcProtocol('https://keycloak.test'),
      })
      await claim('a.test', envSsoConnectionId)
      await claim('b.test', keycloak)
      const all = [
        { providerId: 'keycloak', name: 'Keycloak', vendor: null },
        { providerId: envSsoProviderId, name: 'SSO', vendor: null },
      ]

      expect(await discoverSsoConnections(db, 'Person@A.test')).toEqual([
        { providerId: envSsoProviderId, name: 'SSO', vendor: null },
      ])
      expect(await discoverSsoConnections(db, 'person@b.test')).toEqual([
        { providerId: 'keycloak', name: 'Keycloak', vendor: null },
      ])
      expect(await discoverSsoConnections(db, 'contractor@gmail.test')).toEqual(all)
      expect(await discoverSsoConnections(db)).toEqual(all)
    })

    it('leaves out retired connections and connections with no SSO side', async () => {
      await ensureEnvSsoConnection(db, oidcSettings)
      const retired = await createSsoConnection(db, {
        name: 'Old IdP',
        providerId: 'old-idp',
        protocol: oidcProtocol('https://old.test'),
      })
      await db.update(identityConnection).set({ status: 'retired' }).where(eq(identityConnection.id, retired))
      await db
        .insert(identityConnection)
        .values({ id: crypto.randomUUID(), orgId, name: 'SCIM only', scimConnectionId: 'scim-only' })

      expect(await discoverSsoConnections(db, 'person@old.test')).toEqual([
        { providerId: envSsoProviderId, name: 'SSO', vendor: null },
      ])
    })

    it("names each connection's vendor from its IdP's URLs, a SAML side's by the IdP rather than our entity id", async () => {
      await createSsoConnection(db, {
        name: 'Keycloak',
        providerId: 'keycloak',
        protocol: oidcProtocol('https://sso.acme.test/realms/acme'),
      })
      await createSsoConnection(db, {
        name: 'Entra',
        providerId: 'entra',
        protocol: {
          saml: {
            entityId: 'https://acme.auth0.com/thunderbolt',
            entryPoint: 'https://login.microsoftonline.com/tenant/saml2',
            cert: 'cert',
            idpIssuer: 'https://sts.windows.net/tenant/',
          },
        },
      })
      // The vendor only on the sign-in URL, behind a URN issuer.
      await createSsoConnection(db, {
        name: 'Okta SAML',
        providerId: 'okta-saml',
        protocol: {
          saml: {
            entityId: 'https://thunderbolt.acme.test/sp',
            entryPoint: 'https://acme.okta.com/app/thunderbolt/sso/saml',
            cert: 'cert',
            idpIssuer: 'urn:acme:idp',
          },
        },
      })
      // The vendor only on the discovery URL, behind a custom-domain issuer.
      await createSsoConnection(db, {
        name: 'Okta OIDC',
        providerId: 'okta-oidc',
        protocol: {
          oidc: {
            issuer: 'https://login.acme.test',
            clientId: 'thunderbolt',
            clientSecret: 'secret',
            discoveryEndpoint: 'https://acme.okta.com/.well-known/openid-configuration',
          },
        },
      })
      await createSsoConnection(db, {
        name: 'Zitadel',
        providerId: 'zitadel',
        protocol: oidcProtocol('https://idp.test'),
      })

      expect(await discoverSsoConnections(db)).toEqual([
        { providerId: 'entra', name: 'Entra', vendor: 'entra' },
        { providerId: 'keycloak', name: 'Keycloak', vendor: 'keycloak' },
        { providerId: 'okta-oidc', name: 'Okta OIDC', vendor: 'okta' },
        { providerId: 'okta-saml', name: 'Okta SAML', vendor: 'okta' },
        { providerId: 'zitadel', name: 'Zitadel', vendor: null },
      ])
    })
  })
})

// PGlite runs one query at a time, so only a real Postgres shows a retirement and a SCIM attach interleaving.
describe.skipIf(!postgresTestUrl)('retiring an SSO connection while a SCIM side attaches, on Postgres', () => {
  let postgresDb: Awaited<ReturnType<typeof createPostgresTestDb>>
  let actorId: string

  beforeAll(async () => {
    postgresDb = await createPostgresTestDb()
    actorId = crypto.randomUUID()
    await postgresDb.db.insert(user).values({ id: actorId, name: 'Admin', email: `${actorId}@example.com` })
  })
  afterAll(() => postgresDb.close())

  const newConnection = () => {
    const suffix = crypto.randomUUID()
    return createSsoConnection(postgresDb.db, {
      name: `IdP ${suffix}`,
      providerId: `idp-${suffix}`,
      protocol: oidcProtocol(`https://${suffix}.idp.test`),
      matchClaim: 'sub',
    })
  }

  /** Run `write` on the connection's row in a transaction held open until the returned release. */
  const holdRow = async (id: string, write: Partial<typeof identityConnection.$inferInsert>) => {
    const { promise: written, resolve: wrote } = Promise.withResolvers<void>()
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const done = postgresDb.db.transaction(async (tx) => {
      await tx.update(identityConnection).set(write).where(eq(identityConnection.id, id))
      wrote()
      await held
    })
    await written
    return async () => {
      release()
      await done
    }
  }

  it('refuses the retirement when a SCIM side commits while it waits', async () => {
    const { db } = postgresDb
    const id = await newConnection()
    const commitAttach = await holdRow(id, { scimConnectionId: crypto.randomUUID() })

    const retiring = retireSsoConnection(db, { identityConnectionId: id, actorId }).catch((error: unknown) => error)
    await waitForLockWaiters(db, 1)
    await commitAttach()

    expect(await retiring).toMatchObject({ body: { code: 'SCIM_SIDE_NOT_RETIRED' } })
    const [row] = await db.select().from(identityConnection).where(eq(identityConnection.id, id))
    expect(row.status).toBe('active')
  })

  it('refuses the SCIM side when the retirement commits while it waits', async () => {
    const { db } = postgresDb
    const id = await newConnection()
    const commitRetirement = await holdRow(id, { status: 'retired', retiredAt: new Date(), retiredBy: actorId })

    const attaching = createScimConnection(createAuth(db), { actorId, identityConnectionId: id }).catch(
      (error: unknown) => error,
    )
    await waitForLockWaiters(db, 1)
    await commitRetirement()

    expect(await attaching).toMatchObject({ body: { code: 'SCIM_CONNECTION_UNAVAILABLE' } })
    const [row] = await db.select().from(identityConnection).where(eq(identityConnection.id, id))
    expect(row).toMatchObject({ status: 'retired', scimConnectionId: null })
  })
})
