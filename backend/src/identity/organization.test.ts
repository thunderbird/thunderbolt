/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { envSsoProviderId } from './sso-connections'
import {
  account,
  auditEvent,
  membershipSource,
  orgMembership,
  organization,
  session,
  user,
  waitlist,
} from '@/db/schema'
import { createIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { implicitOrganizationId } from './current-organization'
import { ensureImplicitOrganization } from './organization'

describe('ensureImplicitOrganization', () => {
  // Its own database: the shared test database already has the org, so its backfill never runs there.
  let isolated: IsolatedTestDb
  let db: IsolatedTestDb['db']

  beforeAll(async () => {
    isolated = await createIsolatedTestDb({ withUsageQuotas: false })
    db = isolated.db
  }, 60_000)

  afterAll(async () => {
    await isolated.close()
  })

  beforeEach(async () => {
    // Back to a database that predates organizations.
    await db.delete(membershipSource)
    await db.delete(orgMembership)
    await db.delete(auditEvent)
    await db.delete(organization)
    await db.delete(account)
    await db.delete(session)
    await db.delete(waitlist)
    await db.delete(user)
  })

  const insertUser = async (email: string, isAnonymous = false) => {
    const id = crypto.randomUUID()
    await db.insert(user).values({ id, name: email, email, isAnonymous })
    return id
  }

  const sourcesByUser = async () => {
    const rows = await db
      .select({ userId: orgMembership.userId, kind: membershipSource.kind, ref: membershipSource.ref })
      .from(membershipSource)
      .innerJoin(orgMembership, eq(orgMembership.id, membershipSource.membershipId))
    return new Map(rows.map((row) => [row.userId, row]))
  }

  it('gives every existing non-anonymous user an active membership, with the kind they most likely came by', async () => {
    const ssoUser = await insertUser('sso@example.com')
    await db.insert(account).values({
      id: crypto.randomUUID(),
      accountId: 'idp-subject',
      providerId: envSsoProviderId,
      userId: ssoUser,
      updatedAt: new Date(),
    })
    const waitlistUser = await insertUser('waitlist@example.com')
    const waitlistId = crypto.randomUUID()
    await db.insert(waitlist).values({ id: waitlistId, email: 'waitlist@example.com', status: 'approved' })
    const olderUser = await insertUser('older@example.com')
    const anonymousUser = await insertUser('anon@anonymous.placeholder.invalid', true)

    expect(await ensureImplicitOrganization(db)).toEqual({ organizationCreated: true })

    const sources = await sourcesByUser()
    expect(sources.get(ssoUser)).toEqual({ userId: ssoUser, kind: 'sso', ref: null })
    expect(sources.get(waitlistUser)).toEqual({ userId: waitlistUser, kind: 'waitlist', ref: waitlistId })
    expect(sources.get(olderUser)).toEqual({ userId: olderUser, kind: 'open', ref: null })
    expect(sources.has(anonymousUser)).toBe(false)

    const [event] = await db.select().from(auditEvent)
    expect(event).toMatchObject({ action: 'member.admitted', actorType: 'system', metadata: { backfilled: 3 } })
  })

  const insertSession = async (userId: string) =>
    db.insert(session).values({
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      userId,
      expiresAt: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    })

  it('admits a user an older release signed in after the organization exists, once, on a later boot', async () => {
    const first = await insertUser('first@example.com')
    await ensureImplicitOrganization(db)
    const later = await insertUser('later@example.com')
    await insertSession(later)

    await ensureImplicitOrganization(db)
    await ensureImplicitOrganization(db)

    expect(await db.$count(orgMembership)).toBe(2)
    const sources = await sourcesByUser()
    expect(sources.get(first)?.kind).toBe('open')
    expect(sources.get(later)?.kind).toBe('open')
    expect(await db.$count(membershipSource)).toBe(2)
    expect(await db.select({ id: organization.id }).from(organization)).toEqual([{ id: implicitOrganizationId }])
    expect(await db.$count(auditEvent)).toBe(2)
  })

  it('never admits, on a later boot, a user whose sign-in was refused', async () => {
    expect(await ensureImplicitOrganization(db)).toEqual({ organizationCreated: true })
    // A refused sign-in leaves the user row Better Auth created, but no session.
    const refused = await insertUser('refused@example.com')

    expect(await ensureImplicitOrganization(db)).toEqual({ organizationCreated: false })

    expect(await db.$count(orgMembership, eq(orgMembership.userId, refused))).toBe(0)
  })

  it('backfills past the 65535 bound-parameter limit in one statement', async () => {
    const total = 70_000
    await db.execute(sql`
      insert into "user" (id, name, email)
      select 'bulk-' || n, 'bulk-' || n, 'bulk-' || n || '@example.com' from generate_series(1, ${total}) as n
    `)

    await ensureImplicitOrganization(db)

    expect(await db.$count(orgMembership)).toBe(total)
    expect(await db.$count(membershipSource)).toBe(total)
    const [event] = await db.select().from(auditEvent)
    expect(event).toMatchObject({ metadata: { backfilled: total } })
    // Row-by-row deletes of this many rows would stall the next test's reset.
    await db.execute(sql`truncate table "user", organization cascade`)
  }, 60_000)
})
