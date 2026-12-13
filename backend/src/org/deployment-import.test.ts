/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Settings } from '@/config/settings'
import type { db as DbType } from '@/db/client'
import * as schema from '@/db/schema'
import { auditEvent, orgAgent, orgProviderConnection, orgSecret } from '@/db/schema'
import { isSealed } from '@/lib/secret-box'
import { createTestDb } from '@/test-utils/db'
import { createPostgresTestDb, postgresTestUrl } from '@/test-utils/postgres'
import { createTestSettings } from '@/test-utils/settings'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { type DeploymentImportLog, importDeploymentProviders } from './deployment-import'

const anthropicKey = 'sk-ant-deployment-key-0123'
const pipelines = [
  { id: 'hr-docs', name: 'HR Docs', pipelineName: 'hr-rag', pipelineId: 'uuid-hr', supportedContent: { files: true } },
]

/** A logger that keeps every entry, to assert what was logged and that no key ever was. */
const createCapturingLogger = () => {
  const entries: { level: 'warn' | 'error'; context: DeploymentImportLog; message: string }[] = []
  return {
    entries,
    events: () => entries.map((entry) => entry.context),
    logger: {
      warn: (context: DeploymentImportLog, message: string) => entries.push({ level: 'warn', context, message }),
      error: (context: DeploymentImportLog, message: string) => entries.push({ level: 'error', context, message }),
    },
  }
}

const settingsWith = (overrides: Partial<Settings>) => createTestSettings(overrides)

describe('importDeploymentProviders', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  const connections = () => db.select().from(orgProviderConnection)
  const importedEvents = () => db.select().from(auditEvent).where(eq(auditEvent.action, 'org_connection.imported'))

  it('imports nothing when the env sets no provider', async () => {
    const log = createCapturingLogger()
    await importDeploymentProviders(db, settingsWith({}), log.logger, {})
    expect(await connections()).toHaveLength(0)
    expect(await importedEvents()).toHaveLength(0)
    expect(log.entries).toHaveLength(0)
  })

  it('imports each configured provider once, with its key bound to its stored URL', async () => {
    const settings = settingsWith({
      anthropicApiKey: anthropicKey,
      fireworksApiKey: 'fw-deployment-key-4567',
      exaApiKey: 'exa-deployment-key-89ab',
      tinfoilApiKey: 'tf-deployment-key-cdef',
    })
    const log = createCapturingLogger()
    await importDeploymentProviders(db, settings, log.logger, {})
    await importDeploymentProviders(db, settings, log.logger, {})

    const rows = await db
      .select({
        provider: orgProviderConnection.provider,
        url: orgProviderConnection.url,
        origin: orgProviderConnection.origin,
        enabled: orgProviderConnection.enabled,
        createdBy: orgProviderConnection.createdBy,
        value: orgSecret.value,
        boundUrl: orgSecret.boundUrl,
        last4: orgSecret.last4,
        secretCreatedBy: orgSecret.createdBy,
      })
      .from(orgProviderConnection)
      .innerJoin(orgSecret, eq(orgSecret.id, orgProviderConnection.secretId))
    expect(rows.map((row) => row.provider).sort()).toEqual(['anthropic', 'exa', 'fireworks', 'tinfoil'])
    for (const row of rows) {
      expect(row).toMatchObject({ origin: 'deployment', enabled: true, createdBy: null, secretCreatedBy: null })
      expect(row.boundUrl).toBe(row.url)
    }
    const urls = Object.fromEntries(rows.map((row) => [row.provider, row.url]))
    expect(urls).toEqual({
      anthropic: 'https://api.anthropic.com/',
      exa: 'https://api.exa.ai/',
      fireworks: 'https://api.fireworks.ai/inference/v1',
      tinfoil: 'https://inference.tinfoil.sh/v1',
    })
    expect(rows.find((row) => row.provider === 'anthropic')).toMatchObject({ value: anthropicKey, last4: '0123' })

    const events = await importedEvents()
    expect(events).toHaveLength(4)
    expect(events[0]).toMatchObject({ actorType: 'system', actorId: null, targetType: 'org_connection' })
    const metadata = events.map((event) => event.metadata as Record<string, unknown>)
    expect(metadata.find((entry) => entry.provider === 'anthropic')).toEqual({
      provider: 'anthropic',
      source: 'env',
      credential: 'set',
    })
    expect(log.entries).toHaveLength(0)
  })

  it('blocks re-import of a removed row and warns that it was removed', async () => {
    const settings = settingsWith({ anthropicApiKey: anthropicKey })
    await importDeploymentProviders(db, settings, createCapturingLogger().logger, {})
    await db.update(orgProviderConnection).set({ deletedAt: new Date(), secretId: null })

    const log = createCapturingLogger()
    await importDeploymentProviders(db, settings, log.logger, {})
    expect(await connections()).toHaveLength(1)
    expect(log.events()).toEqual([
      { event: 'deployment_env_ignored', provider: 'anthropic', envVars: ['ANTHROPIC_API_KEY'], removed: true },
    ])
  })

  it('warns with the variable names only when the env changes a stored key, URL or workspace', async () => {
    const before = settingsWith({
      anthropicApiKey: anthropicKey,
      haystackBaseUrl: 'https://haystack.example.test',
      haystackWorkspace: 'default',
    })
    await importDeploymentProviders(db, before, createCapturingLogger().logger, {})

    const after = settingsWith({
      anthropicApiKey: 'sk-ant-rotated-key-9999',
      anthropicBaseUrl: 'https://proxy.example.test',
      haystackBaseUrl: 'https://haystack.example.test',
      haystackWorkspace: 'other',
    })
    const log = createCapturingLogger()
    await importDeploymentProviders(db, after, log.logger, {
      ANTHROPIC_BASE_URL: 'https://proxy.example.test',
      HAYSTACK_BASE_URL: 'https://haystack.example.test',
      HAYSTACK_WORKSPACE: 'other',
    })
    expect(log.events()).toEqual([
      {
        event: 'deployment_env_ignored',
        provider: 'anthropic',
        envVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
        removed: false,
      },
      { event: 'deployment_env_ignored', provider: 'haystack', envVars: ['HAYSTACK_WORKSPACE'], removed: false },
    ])
    expect(JSON.stringify(log.entries)).not.toContain('sk-ant-rotated-key-9999')
    const [anthropic] = await db
      .select({ value: orgSecret.value })
      .from(orgSecret)
      .innerJoin(orgProviderConnection, eq(orgProviderConnection.secretId, orgSecret.id))
      .where(eq(orgProviderConnection.provider, 'anthropic'))
    expect(anthropic.value).toBe(anthropicKey)
    const raw = await db.select({ value: sql<string>`${orgSecret.value}` }).from(orgSecret)
    expect(raw.length).toBeGreaterThan(0)
    expect(raw.every((row) => isSealed(row.value))).toBe(true)
  })

  it('stays silent on an unset URL variable after an admin changed the URL', async () => {
    await importDeploymentProviders(
      db,
      settingsWith({ anthropicApiKey: anthropicKey }),
      createCapturingLogger().logger,
      {},
    )
    await db.update(orgProviderConnection).set({ url: 'https://proxy.example.test/' })
    const log = createCapturingLogger()
    await importDeploymentProviders(db, settingsWith({ anthropicApiKey: anthropicKey }), log.logger, {})
    expect(log.entries).toHaveLength(0)
  })

  it('imports a plain-http URL and a short key as they are, and warns about each rule every start', async () => {
    const settings = settingsWith({ anthropicApiKey: 'short1', anthropicBaseUrl: 'http://llm.internal:8080' })
    const env = { ANTHROPIC_BASE_URL: 'http://llm.internal:8080' }
    const warnings: DeploymentImportLog[] = [
      { event: 'deployment_env_outside_org_rules', envVar: 'ANTHROPIC_BASE_URL', rule: 'https' },
      { event: 'deployment_env_outside_org_rules', envVar: 'ANTHROPIC_API_KEY', rule: 'key_length' },
    ]
    const first = createCapturingLogger()
    await importDeploymentProviders(db, settings, first.logger, env)
    // An unchanged plain-http URL matches the stored one exactly, so it raises no `deployment_env_ignored`.
    const second = createCapturingLogger()
    await importDeploymentProviders(db, settings, second.logger, env)
    expect(first.events()).toEqual(warnings)
    expect(second.events()).toEqual(warnings)

    const [row] = await db
      .select({ url: orgProviderConnection.url, value: orgSecret.value, boundUrl: orgSecret.boundUrl })
      .from(orgProviderConnection)
      .innerJoin(orgSecret, eq(orgSecret.id, orgProviderConnection.secretId))
    expect(row).toEqual({ url: 'http://llm.internal:8080/', value: 'short1', boundUrl: 'http://llm.internal:8080/' })
  })

  it('skips an unparsable URL and a key under 4 characters, leaving them never imported', async () => {
    const log = createCapturingLogger()
    await importDeploymentProviders(
      db,
      settingsWith({ anthropicApiKey: anthropicKey, anthropicBaseUrl: 'not a url', exaApiKey: 'ab😀' }),
      log.logger,
      { ANTHROPIC_BASE_URL: 'not a url' },
    )
    expect(await connections()).toHaveLength(0)
    expect(log.events()).toEqual([
      { event: 'deployment_env_invalid', envVar: 'ANTHROPIC_BASE_URL' },
      { event: 'deployment_env_invalid', envVar: 'EXA_API_KEY' },
    ])
  })

  it('counts the last 4 of a key by code points', async () => {
    await importDeploymentProviders(
      db,
      settingsWith({ exaApiKey: 'exa-key-ending-in-😀' }),
      createCapturingLogger().logger,
      {},
    )
    const [secret] = await db.select().from(orgSecret)
    expect(secret.last4).toBe('in-😀')
  })

  it('logs only the event and the provider when a write fails', async () => {
    // A key ending in a NUL byte makes Postgres refuse the secret insert (its last 4 are stored as text),
    // with an error that can quote the row.
    const poisonedKey = 'sk-ant-poisoned-key\u0000'
    const log = createCapturingLogger()
    await importDeploymentProviders(db, settingsWith({ anthropicApiKey: poisonedKey }), log.logger, {})
    expect(log.entries).toEqual([
      {
        level: 'warn',
        context: { event: 'deployment_env_outside_org_rules', envVar: 'ANTHROPIC_API_KEY', rule: 'key_characters' },
        message: expect.any(String),
      },
      {
        level: 'error',
        context: { event: 'deployment_import_failed', provider: 'anthropic', errorName: expect.any(String) },
        message: expect.any(String),
      },
    ])
    expect(JSON.stringify(log.entries)).not.toContain('poisoned')
    // The failed transaction left nothing behind, so the next start imports it.
    expect(await connections()).toHaveLength(0)
    expect(await db.select().from(orgSecret)).toHaveLength(0)
  })

  describe('Haystack', () => {
    const haystack = (overrides: Partial<Settings> = {}) =>
      settingsWith({
        haystackBaseUrl: 'https://haystack.example.test',
        haystackWorkspace: 'default',
        haystackPipelines: JSON.stringify(pipelines),
        ...overrides,
      })

    it('imports the connection without a key, and each pipeline keyed and named by its slug', async () => {
      await importDeploymentProviders(db, haystack(), createCapturingLogger().logger, {})
      const [connection] = await connections()
      expect(connection).toMatchObject({ provider: 'haystack', config: { workspace: 'default' }, secretId: null })

      const agents = await db.select().from(orgAgent)
      expect(agents).toEqual([
        expect.objectContaining({
          id: 'hr-docs',
          deploymentKey: 'hr-docs',
          name: 'HR Docs',
          url: null,
          category: 'extensible',
          origin: 'deployment',
          enabled: true,
          providerConnectionId: connection.id,
          config: { pipelineName: 'hr-rag', pipelineId: 'uuid-hr', supportedContent: { text: true, files: true } },
        }),
      ])
      const [created] = await db.select().from(auditEvent).where(eq(auditEvent.action, 'org_agent.created'))
      expect(created).toMatchObject({ actorType: 'system', targetId: 'hr-docs' })
      expect(created.metadata).toMatchObject({ source: 'env' })
    })

    it('stays silent on a later start whose pipelines are unchanged', async () => {
      await importDeploymentProviders(db, haystack(), createCapturingLogger().logger, {})
      const log = createCapturingLogger()
      await importDeploymentProviders(db, haystack(), log.logger, {})
      expect(log.entries).toEqual([])
    })

    it('adds a pipeline on a later start and leaves a changed one as stored, with a warning', async () => {
      await importDeploymentProviders(db, haystack(), createCapturingLogger().logger, {})
      const next = [
        { ...pipelines[0], name: 'Renamed' },
        { id: 'legal', name: 'Legal', pipelineName: 'legal-rag', pipelineId: 'uuid-legal' },
      ]
      const log = createCapturingLogger()
      await importDeploymentProviders(db, haystack({ haystackPipelines: JSON.stringify(next) }), log.logger, {})
      const agents = await db.select({ id: orgAgent.id, name: orgAgent.name }).from(orgAgent)
      expect(agents.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: 'hr-docs', name: 'HR Docs' },
        { id: 'legal', name: 'Legal' },
      ])
      expect(log.events()).toEqual([{ event: 'deployment_pipeline_ignored', pipeline: 'hr-docs', removed: false }])
    })

    it('logs only the provider when reading the Haystack connection fails, and imports no pipeline', async () => {
      await importDeploymentProviders(db, haystack({ haystackPipelines: '' }), createCapturingLogger().logger, {})
      const failingReads = new Proxy(db, {
        get: (target, property, receiver) =>
          property === 'select'
            ? () => {
                throw new Error('database down')
              }
            : Reflect.get(target, property, receiver),
      })
      const log = createCapturingLogger()
      await importDeploymentProviders(failingReads, haystack(), log.logger, {})
      expect(log.entries).toContainEqual({
        level: 'error',
        context: { event: 'deployment_import_failed', provider: 'haystack', errorName: expect.any(String) },
        message: expect.any(String),
      })
      expect(await db.select().from(orgAgent)).toHaveLength(0)
    })

    it('names the pipeline, never the error, when one pipeline fails to import', async () => {
      const poisoned = [{ ...pipelines[0], name: 'Bad\u0000name' }]
      const log = createCapturingLogger()
      await importDeploymentProviders(db, haystack({ haystackPipelines: JSON.stringify(poisoned) }), log.logger, {})
      expect(log.entries).toEqual([
        {
          level: 'error',
          context: {
            event: 'deployment_import_failed',
            provider: 'haystack',
            pipeline: 'hr-docs',
            errorName: expect.any(String),
          },
          message: expect.any(String),
        },
      ])
    })

    it('skips the pipelines when the Haystack connection was removed', async () => {
      await importDeploymentProviders(db, haystack({ haystackPipelines: '' }), createCapturingLogger().logger, {})
      await db.update(orgProviderConnection).set({ deletedAt: new Date() })
      const log = createCapturingLogger()
      await importDeploymentProviders(db, haystack(), log.logger, {})
      expect(await db.select().from(orgAgent)).toHaveLength(0)
      expect(log.events()).toContainEqual({ event: 'deployment_pipeline_skipped', pipeline: 'hr-docs' })
    })
  })
})

describe.skipIf(!postgresTestUrl)('importDeploymentProviders on Postgres', () => {
  it('leaves one row, one secret and one event when two workers import at once', async () => {
    const first = await createPostgresTestDb()
    // A second pool on the same database, so the two imports run on separate connections.
    const [{ name }] = (await first.db.execute(sql`select current_database() as name`)) as unknown as { name: string }[]
    const url = new URL(postgresTestUrl!)
    url.pathname = `/${name}`
    const client = postgres(url.toString(), { onnotice: () => {} })
    const second = { db: drizzle({ client, schema }) as unknown as typeof DbType, close: () => client.end() }
    try {
      const settings = settingsWith({ anthropicApiKey: anthropicKey, exaApiKey: 'exa-deployment-key-89ab' })
      const log = createCapturingLogger()
      await Promise.all([
        importDeploymentProviders(first.db, settings, log.logger, {}),
        importDeploymentProviders(second.db, settings, log.logger, {}),
      ])
      expect(await first.db.select().from(orgProviderConnection)).toHaveLength(2)
      expect(await first.db.select().from(orgSecret)).toHaveLength(2)
      expect(
        await first.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_connection.imported')),
      ).toHaveLength(2)
      expect(log.entries).toHaveLength(0)
    } finally {
      await second.close()
      await first.close()
    }
  })
})
