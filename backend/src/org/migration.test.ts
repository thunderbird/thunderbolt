/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import {
  auditEvent,
  identityConnection,
  localGroup,
  orgAgent,
  orgMcpServer,
  orgMembership,
  orgModel,
  orgPolicy,
  orgProviderConnection,
  orgResourceGrant,
  orgSecret,
  orgSkill,
  organization,
  user,
} from '@/db/schema'
import { type FreshDatabase, migrationsFolder, migrationsUpTo, upgradeTestDatabases } from '@/test-utils/migrations'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { readFile, rm } from 'fs/promises'
import { join } from 'path'

/** The last migration before the org resources tables. */
const lastOldMigration = '0048_identity-foundation'

/** Migrating from empty takes seconds, past the suites' 5 s default. */
const migrationTimeoutMs = 60_000

const orgId = 'org-upgrade'
const userId = 'user-upgrade'

/** The constraint a write broke: PGlite reports `constraint`, postgres.js `constraint_name`. */
const violatedConstraint = async (write: Promise<unknown>) => {
  const error = await (async () => {
    try {
      await write
      return null
    } catch (caught) {
      return caught
    }
  })()
  if (!(error instanceof DrizzleQueryError)) {
    throw new Error('The write was not refused by the database')
  }
  const cause = error.cause as { constraint?: string; constraint_name?: string } | undefined
  return cause?.constraint ?? cause?.constraint_name
}

const seedOrgAndUser = async (db: typeof DbType) => {
  const now = new Date()
  await db.insert(organization).values({ id: orgId, name: 'Upgrade', slug: 'upgrade' })
  await db.insert(user).values({
    id: userId,
    name: 'Admin',
    email: 'admin@upgrade.test',
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  })
}

/** One row in every org table, through the columns each later ticket relies on. */
const insertOneOfEach = async (db: typeof DbType) => {
  await db.insert(orgSecret).values({
    id: 'secret-1',
    orgId,
    value: 'sk-test-abcd1234',
    last4: '1234',
    boundUrl: 'https://api.openai.com/v1',
    createdBy: userId,
  })
  await db.insert(orgProviderConnection).values({
    id: 'conn-1',
    orgId,
    provider: 'openai',
    name: 'OpenAI',
    url: 'https://api.openai.com/v1',
    secretId: 'secret-1',
    createdBy: userId,
  })
  await db.insert(orgMcpServer).values({ id: 'mcp-1', orgId, name: 'Docs', url: 'https://mcp.example.test/mcp' })
  await db
    .insert(orgModel)
    .values({ id: 'model-1', orgId, providerConnectionId: 'conn-1', name: 'GPT', model: 'gpt-test' })
  await db
    .insert(orgModel)
    .values({ id: 'model-2', orgId, origin: 'deployment', catalogModel: 'opus-5-5', enabled: false })
  await db.insert(orgSkill).values({ id: 'skill-1', orgId, name: 'summarize', instruction: 'Summarize.' })
  await db.insert(orgAgent).values({ id: 'agent-1', orgId, name: 'Coder', url: 'wss://agent.example.test' })
  await db.insert(localGroup).values({ id: 'group-1', orgId, name: 'Engineering' })
  await db
    .insert(orgResourceGrant)
    .values({ id: 'grant-1', orgId, resourceType: 'agent', resourceId: 'agent-1', localGroupId: 'group-1' })
  await db.insert(orgPolicy).values({ orgId, key: 'personal_models_allowed', value: 'false', updatedBy: userId })
}

it('lists the org resources migration in the journal', async () => {
  const journal = JSON.parse(await readFile(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[]
  }
  expect(journal.entries.map((entry) => entry.tag)).toEqual(
    expect.arrayContaining(['0049_org-resources', '0050_org-model-visibility']),
  )
})

describe.each(upgradeTestDatabases)('org resources migration on $name', ({ skip, open }) => {
  if (skip) {
    it.skip('needs TEST_POSTGRES_URL', () => {})
    return
  }

  let database: FreshDatabase
  let db: typeof DbType

  beforeEach(async () => {
    database = await open()
    db = database.db
  })

  afterEach(async () => {
    await database?.close()
  })

  it(
    'creates every org table on a clean database',
    async () => {
      await database.migrate(migrationsFolder)
      await seedOrgAndUser(db)
      await insertOneOfEach(db)

      expect(await db.select().from(orgPolicy)).toHaveLength(1)
      expect(await db.select().from(orgModel)).toHaveLength(2)
      const [connection] = await db.select().from(orgProviderConnection)
      expect(connection).toMatchObject({ origin: 'admin', enabled: true, config: {}, deletedAt: null })
    },
    migrationTimeoutMs,
  )

  describe('on a database migrated by the previous release', () => {
    let oldMigrations: string

    beforeEach(async () => {
      oldMigrations = await migrationsUpTo(lastOldMigration)
      await database.migrate(oldMigrations)
      await seedOrgAndUser(db)
      await db.insert(orgMembership).values({ id: 'membership-1', orgId, userId })
      await db.insert(localGroup).values({ id: 'group-old', orgId, name: 'Admins' })
      await db.insert(auditEvent).values({
        id: 'event-1',
        orgId,
        action: 'local_group.created',
        outcome: 'success',
        actorType: 'user',
        actorId: userId,
      })
      await database.migrate(migrationsFolder)
    }, migrationTimeoutMs)

    afterEach(async () => {
      await rm(oldMigrations, { recursive: true, force: true })
    })

    it('keeps the existing rows', async () => {
      expect(await db.select({ id: organization.id }).from(organization)).toEqual([{ id: orgId }])
      expect(await db.select({ id: orgMembership.id }).from(orgMembership)).toEqual([{ id: 'membership-1' }])
      expect(await db.select({ id: localGroup.id }).from(localGroup)).toEqual([{ id: 'group-old' }])
      expect(await db.select({ action: auditEvent.action }).from(auditEvent)).toEqual([
        { action: 'local_group.created' },
      ])
    })

    it('refuses a grant with two targets', async () => {
      await db.insert(orgAgent).values({ id: 'agent-1', orgId, name: 'Coder', url: 'wss://agent.example.test' })
      await db.insert(identityConnection).values({ id: 'idc-1', orgId, name: 'Okta' })
      const write = db.insert(orgResourceGrant).values({
        id: 'grant-both',
        orgId,
        resourceType: 'agent',
        resourceId: 'agent-1',
        localGroupId: 'group-old',
        identityConnectionId: 'idc-1',
        scimGroupId: 'scim-group-1',
      })
      expect(await violatedConstraint(write)).toBe('org_resource_grant_one_target')
    })

    it('refuses a second deployment connection for a provider, even after the first is removed', async () => {
      await db.insert(orgProviderConnection).values({
        id: 'deployment-1',
        orgId,
        provider: 'anthropic',
        name: 'Anthropic',
        url: 'https://api.anthropic.com',
        origin: 'deployment',
      })
      await db
        .update(orgProviderConnection)
        .set({ deletedAt: new Date() })
        .where(eq(orgProviderConnection.id, 'deployment-1'))
      const write = db.insert(orgProviderConnection).values({
        id: 'deployment-2',
        orgId,
        provider: 'anthropic',
        name: 'Anthropic',
        url: 'https://api.anthropic.com',
        origin: 'deployment',
      })
      expect(await violatedConstraint(write)).toBe('org_provider_connection_deployment_uidx')
    })

    it('refuses a duplicate live skill slug, and accepts it once the first is removed', async () => {
      await db.insert(orgSkill).values({ id: 'skill-1', orgId, name: 'summarize', instruction: 'Summarize.' })
      const write = db.insert(orgSkill).values({ id: 'skill-2', orgId, name: 'summarize', instruction: 'Again.' })
      expect(await violatedConstraint(write)).toBe('org_skill_org_id_name_uidx')

      await db.update(orgSkill).set({ deletedAt: new Date() }).where(eq(orgSkill.id, 'skill-1'))
      await db.insert(orgSkill).values({ id: 'skill-3', orgId, name: 'summarize', instruction: 'Again.' })
      expect(await db.select().from(orgSkill)).toHaveLength(2)
    })

    it('accepts a deployment model with no connection, and refuses one with no catalog slug', async () => {
      await db.insert(orgModel).values({
        id: 'model-x',
        orgId,
        origin: 'deployment',
        catalogModel: 'opus-5-5',
        name: 'Opus',
        model: 'claude-opus-5-5',
      })
      const noSlug = db.insert(orgModel).values({ id: 'model-z', orgId, origin: 'deployment', name: 'Opus' })
      expect(await violatedConstraint(noSlug)).toBe('org_model_origin_shape')
    })

    it('defaults a model to members only, and refuses an unknown visibility', async () => {
      await db.insert(orgModel).values({ id: 'model-v', orgId, origin: 'deployment', catalogModel: 'opus-5-5' })
      const [row] = await db.select().from(orgModel)
      expect(row).toMatchObject({ visibility: 'members', maxOutputTokens: null })
      const write = db.insert(orgModel).values({
        id: 'model-w',
        orgId,
        origin: 'deployment',
        catalogModel: 'glm-5-3',
        visibility: 'public' as 'members',
      })
      expect(await violatedConstraint(write)).toBe('org_model_visibility')
    })

    it('refuses an admin model with no connection', async () => {
      const orphan = db.insert(orgModel).values({ id: 'model-y', orgId, name: 'GPT', model: 'gpt-test' })
      expect(await violatedConstraint(orphan)).toBe('org_model_origin_shape')
    })

    it('refuses an agent with no endpoint, and a deployment agent with no key', async () => {
      const noEndpoint = db.insert(orgAgent).values({ id: 'agent-x', orgId, name: 'Nowhere' })
      expect(await violatedConstraint(noEndpoint)).toBe('org_agent_endpoint')
      const noKey = db
        .insert(orgAgent)
        .values({ id: 'agent-y', orgId, name: 'Pipeline', url: 'wss://agent.example.test', origin: 'deployment' })
      expect(await violatedConstraint(noKey)).toBe('org_agent_origin_shape')
    })

    it('refuses a secret whose last 4 is not 4 characters', async () => {
      const write = db.insert(orgSecret).values({
        id: 'secret-x',
        orgId,
        value: 'sk-test-abcd1234',
        last4: '34',
        boundUrl: 'https://api.openai.com/v1',
      })
      expect(await violatedConstraint(write)).toBe('org_secret_last4_length')
    })
  })
  describe('on a database that already ran the org resources migration', () => {
    let oldMigrations: string

    beforeEach(async () => {
      oldMigrations = await migrationsUpTo('0049_org-resources')
      await database.migrate(oldMigrations)
      await seedOrgAndUser(db)
      await db.execute(sql`insert into org_provider_connection (id, org_id, provider, name, url)
        values ('conn-old', ${orgId}, 'openai', 'OpenAI', 'https://api.openai.com/v1')`)
      await db.execute(sql`insert into org_model (id, org_id, provider_connection_id, name, model)
        values ('model-old', ${orgId}, 'conn-old', 'GPT', 'gpt-test')`)
      await db.execute(sql`insert into org_model (id, org_id, origin, catalog_model, enabled)
        values ('switch-old', ${orgId}, 'deployment', 'opus-5-5', false)`)
      await database.migrate(migrationsFolder)
    }, migrationTimeoutMs)

    afterEach(async () => {
      await rm(oldMigrations, { recursive: true, force: true })
    })

    it('keeps the models members only, with no output limit', async () => {
      const rows = await db.select().from(orgModel).orderBy(orgModel.id)
      expect(rows.map((row) => row.id)).toEqual(['model-old', 'switch-old'])
      for (const row of rows) {
        expect(row).toMatchObject({ visibility: 'members', maxOutputTokens: null })
      }
      expect(rows[1]).toMatchObject({ enabled: false, name: null })
    })
  })
})
