/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type Auth, createAuth } from '@/auth/auth'
import { createBetterAuthPlugin } from '@/auth/elysia-plugin'
import * as settingsModule from '@/config/settings'
import type { db as DbType } from '@/db/client'
import { auditEvent, invitation, localGroup, localGroupMember, orgDomain, orgMembership, user } from '@/db/schema'
import { getSharedIsolatedTestDb } from '@/test-utils/db'
import { createFakeOidcIdps, type FakeOidcIdps, fakeOidcClientId } from '@/test-utils/fake-oidc'
import { grantTestAdmin, insertTestUsers } from '@/test-utils/identity'
import { createPostgresTestDb, postgresTestUrl } from '@/test-utils/postgres'
import { createScimClient, keycloakUser, type ScimClient, uniqueSuffix } from '@/test-utils/scim'
import { createTestSettings } from '@/test-utils/settings'
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { getCurrentOrganizationId } from '../current-organization'
import { createScimConnection } from '../scim/connections'
import { createSsoConnection } from '../sso-connections'
import { applyReviewedInvitation, createInvitation, hasUsableInvitation, revokeInvitation } from './invitations'

/*
 * A pending invitation for someone who joins another way than its email code: by SSO, by SCIM or
 * by the bootstrap admin grant. It applies at once when that way vouches for the address as the
 * link rules would, and waits for an admin's review otherwise.
 */

const databases = [
  {
    name: 'PGlite',
    skip: false,
    open: async () => ({ db: (await getSharedIsolatedTestDb()).db, close: async () => {} }),
  },
  { name: 'Postgres', skip: !postgresTestUrl, open: createPostgresTestDb },
]

describe.each(databases)('a pending invitation when its person joins another way, on $name', ({ skip, open }) => {
  if (skip) {
    it.skip('needs TEST_POSTGRES_URL', () => {})
    return
  }
  const orgId = getCurrentOrganizationId()
  const runSuffix = uniqueSuffix()
  const realms = ['plain', 'other', 'scimmed']
  const issuerOf = (realm: string) => `https://${realm}-${runSuffix}.idp.test`
  const bootstrapDomain = `boot-${runSuffix}.test`
  const bootstrapHeld = `boot-held-${runSuffix}@elsewhere.test`
  const bootstrapClaimed = `boot@${bootstrapDomain}`
  const returningDomain = `again-${runSuffix}.test`
  const bootstrapReturning = `boot-again@${returningDomain}`
  let db: typeof DbType
  let close: () => Promise<void>
  let auth: Auth
  let app: { handle: (request: Request) => Promise<Response> }
  let idps: FakeOidcIdps
  let settingsSpy: ReturnType<typeof spyOn>
  let adminId: string
  type Connection = { id: string; providerId: string; issuer: string }
  let plain: Connection
  let other: Connection
  let scimmed: Connection & { scim: ScimClient }

  const newConnection = async (realm: string): Promise<Connection> => {
    const providerId = `${realm}-${runSuffix}`
    const issuer = issuerOf(realm)
    const id = await createSsoConnection(db, {
      name: `${realm} ${runSuffix}`,
      providerId,
      protocol: { oidc: { issuer, clientId: fakeOidcClientId, clientSecret: `${realm}-secret` } },
      matchClaim: 'sub',
    })
    return { id, providerId, issuer }
  }

  beforeAll(async () => {
    ;({ db, close } = await open())
    settingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue(
      createTestSettings({
        logLevel: 'ERROR',
        posthogHost: '',
        authMode: 'oidc',
        oidcIssuer: 'https://env.idp.test',
        oidcClientId: fakeOidcClientId,
        oidcClientSecret: 'env-secret',
        bootstrapAdminEmails: `${bootstrapHeld},${bootstrapClaimed},${bootstrapReturning}`,
      }),
    )
    idps = await createFakeOidcIdps(realms.map(issuerOf))
    await idps.withIdps(async () => {
      auth = createAuth(db)
      const elysia = new Elysia({ prefix: '/v1' }).use(createBetterAuthPlugin(db).plugin)
      app = { handle: (request) => elysia.handle(request) }
    })
    adminId = `settle-admin-${runSuffix}`
    await insertTestUsers(db, { id: adminId, name: 'Admin', email: `${adminId}@example.com`, emailVerified: true })
    await grantTestAdmin(db, adminId)
    plain = await newConnection('plain')
    other = await newConnection('other')
    const scimSide = await newConnection('scimmed')
    const { token } = await createScimConnection(auth, { actorId: adminId, identityConnectionId: scimSide.id })
    scimmed = { ...scimSide, scim: createScimClient(app.handle, token) }
  })

  afterAll(async () => {
    settingsSpy.mockRestore()
    await close()
  })

  /** An invitation giving a name and a group, from the admin; overridden, so a claimed domain takes it too. */
  const invite = async (email: string) => {
    const groupId = `group-${uniqueSuffix()}`
    await db.insert(localGroup).values({ id: groupId, orgId, name: `Engineering ${groupId}` })
    const row = await createInvitation(
      db,
      {
        email,
        invitedBy: adminId,
        locale: 'en',
        name: 'Invited Name',
        localGroupIds: [groupId],
        idpOverride: true,
      },
      async () => {},
    )
    return { invitationId: row.id, groupId }
  }

  /** An invitation held for review: SCIM provisions its person, at a domain its connection doesn't claim. */
  const holdForReview = async (email: string) => {
    const invited = await invite(email)
    await provision(email)
    return invited
  }

  const claimDomain = async (domain: string, connectionId: string) => {
    await db.insert(orgDomain).values({
      id: crypto.randomUUID(),
      orgId,
      domain,
      verificationToken: 't',
      verifiedAt: new Date(),
      claimedByConnectionId: connectionId,
    })
  }

  const signIn = (connection: Connection, email: string, claims?: Record<string, unknown>) =>
    idps.signIn(app, { providerId: connection.providerId, issuer: connection.issuer, subject: email, email, claims })

  const provision = (email: string) =>
    scimmed.scim.call('POST', '/Users', { body: keycloakUser(email, email, crypto.randomUUID()) })

  const userIdOf = async (email: string) =>
    (await db.select({ id: user.id }).from(user).where(eq(user.email, email)))[0]!.id

  const invitationOf = async (invitationId: string) =>
    (await db.select().from(invitation).where(eq(invitation.id, invitationId)))[0]

  const groupIdsOf = async (userId: string) =>
    (
      await db
        .select({ id: localGroupMember.localGroupId })
        .from(localGroupMember)
        .innerJoin(orgMembership, eq(orgMembership.id, localGroupMember.membershipId))
        .where(eq(orgMembership.userId, userId))
    ).map((row) => row.id)

  const nameOf = async (userId: string) =>
    (await db.select({ name: user.name }).from(user).where(eq(user.id, userId)))[0].name

  const apply = async (invitationId: string) =>
    applyReviewedInvitation(
      { adapter: (await auth.$context).adapter, database: db },
      { invitationId, actorId: adminId },
    )

  const eventOf = async (action: string, invitationId: string) =>
    (
      await db
        .select()
        .from(auditEvent)
        .where(
          and(
            eq(auditEvent.action, action as typeof auditEvent.$inferSelect.action),
            eq(auditEvent.targetId, invitationId),
          ),
        )
    )[0]

  it('applies at once on an SSO sign-in through a connection without SCIM, with a verified email', async () => {
    const email = `ada-${uniqueSuffix()}@plain.test`
    const { invitationId, groupId } = await invite(email)

    expect((await signIn(plain, email)).status).toBe(302)

    const userId = await userIdOf(email)
    expect(await groupIdsOf(userId)).toEqual([groupId])
    expect(await invitationOf(invitationId)).toMatchObject({ status: 'accepted', acceptedByUserId: userId })
    expect(await eventOf('invitation.accepted', invitationId)).toMatchObject({
      actorId: userId,
      connectionId: plain.id,
      metadata: { via: 'sso', userId, reviewed: false },
    })
    // The provider's name stands: the invited one only fills a name the person has none of.
    expect(await nameOf(userId)).toBe('SSO User')
  })

  it('matches the invitation whatever case the provider writes the address in', async () => {
    const local = `case-${uniqueSuffix()}`
    const { invitationId } = await invite(`${local}@plain.test`)

    expect((await signIn(plain, `${local.toUpperCase()}@Plain.Test`)).status).toBe(302)

    expect((await invitationOf(invitationId)).status).toBe('accepted')
  })

  it('treats a missing email_verified as verified, as linking does', async () => {
    const email = `grace-${uniqueSuffix()}@plain.test`
    const { invitationId } = await invite(email)

    expect((await signIn(plain, email, {})).status).toBe(302)

    expect((await invitationOf(invitationId)).status).toBe('accepted')
  })

  it('leaves the invitation pending when SSO refuses an address the provider says is unverified', async () => {
    const email = `ken-${uniqueSuffix()}@plain.test`
    const { invitationId } = await invite(email)

    await signIn(plain, email, { email_verified: false })

    expect(await db.$count(user, eq(user.email, email))).toBe(0)
    expect((await invitationOf(invitationId)).status).toBe('pending')
  })

  it("holds for review when SCIM provisions an address its connection doesn't claim, and an admin applies it", async () => {
    const email = `ken-${uniqueSuffix()}@elsewhere.test`
    const { invitationId, groupId } = await holdForReview(email)

    const userId = await userIdOf(email)
    expect(await groupIdsOf(userId)).toEqual([])
    expect(await invitationOf(invitationId)).toMatchObject({
      status: 'in_review',
      acceptedByUserId: null,
      joinedUserId: userId,
      joinedVia: 'scim',
      joinedConnectionId: scimmed.id,
      heldReason: 'domain_unclaimed',
    })
    expect(await eventOf('invitation.held_for_review', invitationId)).toMatchObject({
      actorType: 'scim_connection',
      actorId: scimmed.id,
      connectionId: scimmed.id,
      metadata: { via: 'scim', userId, heldReason: 'domain_unclaimed' },
    })
    // Review doesn't expire: the person has already joined.
    await db
      .update(invitation)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitation.id, invitationId))

    await apply(invitationId)

    expect(await groupIdsOf(userId)).toEqual([groupId])
    expect(await invitationOf(invitationId)).toMatchObject({ status: 'accepted', acceptedByUserId: userId })
    expect(await eventOf('invitation.accepted', invitationId)).toMatchObject({
      actorId: adminId,
      connectionId: scimmed.id,
      metadata: { via: 'scim', userId, reviewed: true },
    })
    const [added] = await db
      .select({ addedBy: localGroupMember.addedBy })
      .from(localGroupMember)
      .innerJoin(orgMembership, eq(orgMembership.id, localGroupMember.membershipId))
      .where(eq(orgMembership.userId, userId))
    expect(added.addedBy).toBe(adminId)
    await expect(apply(invitationId)).rejects.toMatchObject({ code: 'INVITATION_NOT_FOUND' })
    // Dismiss loses to the Apply that got there first: no revoke, and no event.
    await expect(revokeInvitation(db, { invitationId, revokedBy: adminId })).rejects.toMatchObject({
      code: 'INVITATION_NOT_FOUND',
    })
    expect(await invitationOf(invitationId)).toMatchObject({ status: 'accepted' })
    expect(await eventOf('invitation.revoked', invitationId)).toBeUndefined()
  })

  it('applies the same grants on review as an email code would, the invited name included', async () => {
    const reviewed = `rev-${uniqueSuffix()}@elsewhere.test`
    const { invitationId, groupId } = await holdForReview(reviewed)
    const userId = await userIdOf(reviewed)
    // A person with no name yet takes the invited one, as an email-code sign-up does.
    await db.update(user).set({ name: '' }).where(eq(user.id, userId))

    await apply(invitationId)

    expect(await groupIdsOf(userId)).toEqual([groupId])
    expect(await nameOf(userId)).toBe('Invited Name')
  })

  it('skips a group deleted before Apply, and still accepts the invitation', async () => {
    const email = `del-${uniqueSuffix()}@elsewhere.test`
    const { invitationId, groupId } = await holdForReview(email)
    await db.delete(localGroup).where(eq(localGroup.id, groupId))

    await apply(invitationId)

    expect(await groupIdsOf(await userIdOf(email))).toEqual([])
    expect((await invitationOf(invitationId)).status).toBe('accepted')
  })

  it('leaves the invitation pending when SSO refuses a domain another connection claims', async () => {
    const domain = `claimed-${uniqueSuffix()}.test`
    await claimDomain(domain, other.id)
    const email = `lin@${domain}`
    const { invitationId } = await invite(email)

    await signIn(plain, email)

    expect(await db.$count(user, eq(user.email, email))).toBe(0)
    expect((await invitationOf(invitationId)).status).toBe('pending')
  })

  it('applies at once on a SCIM create when the connection claims the domain, and holds it otherwise', async () => {
    const domain = `scim-${uniqueSuffix()}.test`
    await claimDomain(domain, scimmed.id)
    const claimed = `ada@${domain}`
    const unclaimed = `ada-${uniqueSuffix()}@elsewhere.test`
    const claimedInvitation = await invite(claimed)
    const unclaimedInvitation = await invite(unclaimed)

    // The provider writes the claimed address in another case.
    expect((await provision(claimed.toUpperCase())).status).toBe(201)
    expect((await provision(unclaimed)).status).toBe(201)

    const claimedUserId = await userIdOf(claimed)
    expect(await groupIdsOf(claimedUserId)).toEqual([claimedInvitation.groupId])
    // The connection provisioned them, so it is what acts.
    const scimActor = { actorType: 'scim_connection', actorId: scimmed.id, connectionId: scimmed.id }
    expect(await eventOf('invitation.accepted', claimedInvitation.invitationId)).toMatchObject({
      ...scimActor,
      metadata: { via: 'scim', userId: claimedUserId, reviewed: false },
    })
    const [added] = await db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'local_group.member_added'), eq(auditEvent.targetId, claimedInvitation.groupId)))
    expect(added).toMatchObject({ actorType: 'scim_connection', actorId: scimmed.id })
    expect(await invitationOf(unclaimedInvitation.invitationId)).toMatchObject({
      status: 'in_review',
      joinedUserId: await userIdOf(unclaimed),
      joinedVia: 'scim',
      joinedConnectionId: scimmed.id,
      heldReason: 'domain_unclaimed',
    })
    expect(await eventOf('invitation.held_for_review', unclaimedInvitation.invitationId)).toMatchObject(scimActor)
    expect(await groupIdsOf(await userIdOf(unclaimed))).toEqual([])
  })

  it('leaves an expired invitation alone', async () => {
    const email = `old-${uniqueSuffix()}@plain.test`
    const { invitationId } = await invite(email)
    await db
      .update(invitation)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitation.id, invitationId))

    expect((await signIn(plain, email)).status).toBe(302)

    expect((await invitationOf(invitationId)).status).toBe('pending')
    expect(await groupIdsOf(await userIdOf(email))).toEqual([])
  })

  it('refuses to apply once the member has no access, and dismisses it as a revoke', async () => {
    const email = `ida-${uniqueSuffix()}@elsewhere.test`
    const { invitationId } = await holdForReview(email)
    const userId = await userIdOf(email)
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

    await expect(apply(invitationId)).rejects.toMatchObject({ code: 'INVITATION_MEMBER_UNAVAILABLE' })
    expect((await invitationOf(invitationId)).status).toBe('in_review')

    await revokeInvitation(db, { invitationId, revokedBy: adminId })

    expect(await invitationOf(invitationId)).toMatchObject({ status: 'revoked', revokedBy: adminId })
    expect(await eventOf('invitation.revoked', invitationId)).toMatchObject({
      actorId: adminId,
      connectionId: scimmed.id,
      metadata: { reason: 'dismissed_review' },
    })
  })

  it("follows the sign-in's own path for a member only the bootstrap admin grant admitted", async () => {
    // A connection with SCIM admits nobody by SSO alone, so the bootstrap grant is what admits them.
    await claimDomain(bootstrapDomain, scimmed.id)
    const held = await invite(bootstrapHeld)
    const applied = await invite(bootstrapClaimed)

    expect((await signIn(scimmed, bootstrapHeld)).status).toBe(302)
    expect((await signIn(scimmed, bootstrapClaimed)).status).toBe(302)

    expect(await invitationOf(held.invitationId)).toMatchObject({
      status: 'in_review',
      joinedVia: 'bootstrap',
      heldReason: 'domain_unclaimed',
    })
    expect(await invitationOf(applied.invitationId)).toMatchObject({ status: 'accepted' })
    const appliedUserId = await userIdOf(bootstrapClaimed)
    expect(await groupIdsOf(appliedUserId)).toEqual([applied.groupId])
    expect(await eventOf('invitation.accepted', applied.invitationId)).toMatchObject({
      connectionId: scimmed.id,
      metadata: { via: 'bootstrap', userId: appliedUserId, reviewed: false },
    })

    // Applying the held one finds the group already added: nothing is added, or audited, twice.
    const heldUserId = await userIdOf(bootstrapHeld)
    const [membership] = await db.select().from(orgMembership).where(eq(orgMembership.userId, heldUserId))
    await db
      .insert(localGroupMember)
      .values({ id: crypto.randomUUID(), orgId, localGroupId: held.groupId, membershipId: membership.id })
    await apply(held.invitationId)
    expect(
      await db.$count(
        auditEvent,
        and(eq(auditEvent.action, 'local_group.member_added'), eq(auditEvent.targetId, held.groupId)),
      ),
    ).toBe(0)
    expect((await invitationOf(held.invitationId)).status).toBe('accepted')
  })

  it('settles the invitation of a bootstrap admin whose grant was already applied and who has no membership', async () => {
    await claimDomain(returningDomain, scimmed.id)
    expect((await signIn(scimmed, bootstrapReturning)).status).toBe(302)
    const userId = await userIdOf(bootstrapReturning)
    await db.delete(orgMembership).where(eq(orgMembership.userId, userId))
    const { invitationId, groupId } = await invite(bootstrapReturning)

    expect((await signIn(scimmed, bootstrapReturning)).status).toBe(302)

    expect((await invitationOf(invitationId)).status).toBe('accepted')
    expect(await groupIdsOf(userId)).toEqual([groupId])
  })

  it('revokes an invitation in review when the address is invited again', async () => {
    const email = `reinvite-${uniqueSuffix()}@elsewhere.test`
    const { invitationId } = await holdForReview(email)
    expect((await invitationOf(invitationId)).status).toBe('in_review')
    await db.delete(orgMembership).where(eq(orgMembership.userId, await userIdOf(email)))

    const next = await invite(email)

    expect((await invitationOf(invitationId)).status).toBe('revoked')
    expect((await invitationOf(next.invitationId)).status).toBe('pending')
    expect(await eventOf('invitation.revoked', invitationId)).toMatchObject({ actorId: adminId })
  })

  it('audits the name applying an invitation gives the member', async () => {
    const email = `named-${uniqueSuffix()}@elsewhere.test`
    const { invitationId } = await holdForReview(email)
    const userId = await userIdOf(email)
    await db.update(user).set({ name: '' }).where(eq(user.id, userId))

    await apply(invitationId)

    expect(await nameOf(userId)).toBe('Invited Name')
    const [event] = await db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'member.updated'), eq(auditEvent.targetId, userId)))
    expect(event).toMatchObject({
      actorId: adminId,
      metadata: { fields: ['name'], invitationId, changes: { name: { from: '', to: 'Invited Name' } } },
    })
  })

  it('grants nothing on an SSO sign-in once a later domain claim closed the invitation', async () => {
    const domain = `closed-${uniqueSuffix()}.test`
    const email = `late@${domain}`
    const { invitationId, groupId } = await invite(email)
    await db.update(invitation).set({ idpOverride: false }).where(eq(invitation.id, invitationId))
    await claimDomain(domain, plain.id)
    expect(await hasUsableInvitation(db, email)).toBe(false)

    expect((await signIn(plain, email)).status).toBe(302)

    const userId = await userIdOf(email)
    expect((await invitationOf(invitationId)).status).toBe('pending')
    expect(await groupIdsOf(userId)).not.toContain(groupId)
  })
})
