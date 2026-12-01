/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgModel, orgProviderConnection, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection } from '@/test-utils/deployment-connections'
import type { DnsLookup } from '@/utils/url-validation'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createOrgProviderConnection, deleteOrgProviderConnection, updateOrgProviderConnection } from './connections'
import { createOrgModels, deleteOrgModel, findOrgModelForCall, listOrgModels, updateOrgModel } from './models'

const key = 'sk-test-org-models-0123'
const actorId = 'admin-1'
const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
const deps = { dnsLookup: publicDns }

/** What a call threw, or null. */
const thrown = async (call: () => Promise<unknown>) => {
  try {
    await call()
    return null
  } catch (error) {
    return error
  }
}

describe('org models', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    const now = new Date()
    await db.insert(user).values({
      id: actorId,
      name: 'Admin',
      email: 'admin@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
  })

  afterEach(async () => {
    await cleanup()
  })

  const createConnection = (name = 'OpenAI') =>
    createOrgProviderConnection(db, { provider: 'openai', name, apiKey: key, actorId }, deps)

  const add = (providerConnectionId: string, models: { model: string; name: string }[]) =>
    createOrgModels(db, { providerConnectionId, models, actorId })

  const events = (action: string) => db.select().from(auditEvent).where(eq(auditEvent.action, action))

  it('adds a batch, skipping a repeat in it and a model the connection already has', async () => {
    const connection = await createConnection()
    const [first] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
    const items = await add(connection.id, [
      { model: ' gpt-a ', name: 'A again' },
      { model: 'gpt-b', name: 'B' },
      { model: 'gpt-b', name: 'B twice' },
    ])
    expect(items.map(({ id, model, name }) => ({ id, model, name }))).toEqual([
      { id: first.id, model: 'gpt-a', name: 'A' },
      { id: expect.any(String), model: 'gpt-b', name: 'B' },
    ])
    expect(items[1]).toMatchObject({
      providerConnectionId: connection.id,
      connectionName: 'OpenAI',
      provider: 'openai',
      connectionEnabled: true,
      enabled: true,
      toolUsage: true,
      imageSupport: null,
    })
    expect((await listOrgModels(db)).map((model) => model.name)).toEqual(['A', 'B'])
    const created = await events('org_model.created')
    expect(created).toHaveLength(2)
    expect(created.map((event) => event.metadata)).toContainEqual({
      name: 'B',
      model: 'gpt-b',
      providerConnectionId: connection.id,
    })
  })

  it('refuses a turned-off connection with a 409, a removed one with a 404 and one with no wire with a 422', async () => {
    const off = await createConnection('Off')
    await updateOrgProviderConnection(db, { id: off.id, enabled: false, actorId }, deps)
    const removed = await createConnection('Removed')
    await deleteOrgProviderConnection(db, { id: removed.id, actorId })
    const [tinfoil] = await db
      .insert(orgProviderConnection)
      .values({
        id: 'tinfoil-connection',
        orgId: getCurrentOrganizationId(),
        provider: 'tinfoil',
        name: 'Tinfoil',
        url: 'https://tinfoil.example.com/v1',
        origin: 'deployment',
      })
      .returning()
    const models = [{ model: 'm', name: 'M' }]
    expect(await thrown(() => add(off.id, models))).toMatchObject({
      statusCode: 409,
      body: { code: 'ORG_CONNECTION_DISABLED' },
    })
    for (const id of [removed.id, 'no-such-connection']) {
      expect(await thrown(() => add(id, models))).toMatchObject({
        statusCode: 404,
        body: { code: 'ORG_CONNECTION_NOT_FOUND' },
      })
    }
    expect(await thrown(() => add(tinfoil.id, models))).toMatchObject({
      statusCode: 422,
      body: { code: 'ORG_INVALID_REQUEST' },
    })
    expect(await listOrgModels(db)).toEqual([])
    expect(await events('org_model.created')).toEqual([])
  })

  it('renames, toggles, repoints and changes tool use, auditing only the four short fields', async () => {
    const connection = await createConnection()
    const [model] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
    const updated = await updateOrgModel(db, {
      id: model.id,
      patch: { name: 'Renamed', model: ' gpt-b ', toolUsage: false, enabled: false },
      actorId,
    })
    expect(updated).toMatchObject({ name: 'Renamed', model: 'gpt-b', toolUsage: false, enabled: false })
    const [event] = await events('org_model.updated')
    expect(event.changes).toEqual({
      name: { from: 'A', to: 'Renamed' },
      model: { from: 'gpt-a', to: 'gpt-b' },
      toolUsage: { from: true, to: false },
      enabled: { from: true, to: false },
    })
    expect(event.metadata).toBeNull()
  })

  it('writes nothing for a change to nothing', async () => {
    const connection = await createConnection()
    const [model] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
    expect(await updateOrgModel(db, { id: model.id, patch: { name: 'A', enabled: true }, actorId })).toMatchObject({
      name: 'A',
    })
    expect(await events('org_model.updated')).toEqual([])
  })

  it('removes a model softly, and refuses it afterwards', async () => {
    const connection = await createConnection()
    const [model] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
    await deleteOrgModel(db, { id: model.id, actorId })
    const [row] = await db.select().from(orgModel).where(eq(orgModel.id, model.id))
    expect(row.deletedAt).toBeInstanceOf(Date)
    expect(await listOrgModels(db)).toEqual([])
    expect((await events('org_model.deleted')).map((event) => event.metadata)).toEqual([{ name: 'A' }])
    for (const call of [
      () => updateOrgModel(db, { id: model.id, patch: { name: 'B' }, actorId }),
      () => deleteOrgModel(db, { id: model.id, actorId }),
    ]) {
      expect(await thrown(call)).toMatchObject({ statusCode: 404, body: { code: 'ORG_MODEL_NOT_FOUND' } })
    }
    // Removal frees the model id: it can be added again.
    expect(await add(connection.id, [{ model: 'gpt-a', name: 'A' }])).toHaveLength(1)
  })

  it('drops the models of a removed connection from the list, and shows a turned-off one as off', async () => {
    const kept = await createConnection('Kept')
    const removed = await createConnection('Removed')
    await add(kept.id, [{ model: 'gpt-a', name: 'A' }])
    const [gone] = await add(removed.id, [{ model: 'gpt-b', name: 'B' }])
    await updateOrgProviderConnection(db, { id: kept.id, enabled: false, actorId }, deps)
    await deleteOrgProviderConnection(db, { id: removed.id, actorId })
    expect((await listOrgModels(db)).map(({ name, connectionEnabled }) => ({ name, connectionEnabled }))).toEqual([
      { name: 'A', connectionEnabled: false },
    ])
    expect(await thrown(() => updateOrgModel(db, { id: gone.id, patch: { name: 'C' }, actorId }))).toMatchObject({
      statusCode: 404,
      body: { code: 'ORG_MODEL_NOT_FOUND' },
    })
  })

  it('keeps org models off a deployment connection: refused at create, never listed and refused at inference', async () => {
    const connectionId = await seedDeploymentConnection(db, { provider: 'anthropic', key })
    expect(await thrown(() => add(connectionId, [{ model: 'claude-x', name: 'X' }]))).toMatchObject({
      statusCode: 422,
      body: { code: 'ORG_INVALID_REQUEST' },
    })
    // One written before the rule, straight to the table.
    const [row] = await db
      .insert(orgModel)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        providerConnectionId: connectionId,
        name: 'Ledgerless',
        model: 'claude-x',
      })
      .returning()
    expect(await listOrgModels(db)).toEqual([])
    expect(await findOrgModelForCall(db, row.id)).toEqual({ state: 'deleted' })
  })

  it('never shows or changes a deployment row', async () => {
    const [row] = await db
      .insert(orgModel)
      .values({
        id: 'catalog-switch',
        orgId: getCurrentOrganizationId(),
        origin: 'deployment',
        catalogModel: 'gpt-oss',
      })
      .returning()
    expect(await listOrgModels(db)).toEqual([])
    for (const call of [
      () => updateOrgModel(db, { id: row.id, patch: { enabled: false }, actorId }),
      () => deleteOrgModel(db, { id: row.id, actorId }),
    ]) {
      expect(await thrown(call)).toMatchObject({ statusCode: 404, body: { code: 'ORG_MODEL_NOT_FOUND' } })
    }
  })

  it('refuses repointing a model onto an id its connection already has, and forgets image support on a repoint', async () => {
    const connection = await createConnection()
    const [a] = await createOrgModels(db, {
      providerConnectionId: connection.id,
      models: [{ model: 'gpt-a', name: 'A', imageSupport: 'supported' }],
      actorId,
    })
    await add(connection.id, [{ model: 'gpt-b', name: 'B' }])
    expect(await thrown(() => updateOrgModel(db, { id: a.id, patch: { model: ' gpt-b ' }, actorId }))).toMatchObject({
      statusCode: 409,
      body: { code: 'ORG_MODEL_TAKEN' },
    })
    expect(await updateOrgModel(db, { id: a.id, patch: { name: 'Renamed' }, actorId })).toMatchObject({
      imageSupport: 'supported',
    })
    expect(await updateOrgModel(db, { id: a.id, patch: { model: 'gpt-c' }, actorId })).toMatchObject({
      model: 'gpt-c',
      imageSupport: null,
    })
  })
})
