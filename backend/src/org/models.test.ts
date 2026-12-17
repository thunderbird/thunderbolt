/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, inferencePrices, orgModel, orgProviderConnection, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection, seedManagedModels } from '@/test-utils/deployment-connections'
import type { DnsLookup } from '@/utils/url-validation'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { usdPerMTokToNano, nanoToUsdPerMTok } from '@shared/org-models'
import { and, eq } from 'drizzle-orm'
import { createOrgProviderConnection, deleteOrgProviderConnection, updateOrgProviderConnection } from './connections'
import { fetchConfidentialModelCatalog } from './model-upstream'
import {
  createOrgModels,
  deleteOrgModel,
  listOrgModelCatalog,
  listOrgModelPrices,
  listOrgModels,
  resolveModelForCall,
  testOrgModel,
  updateOrgModel,
} from './models'

const key = 'sk-test-org-models-0123'
const actorId = 'admin-1'
const member = { id: actorId, isAnonymous: false }
const opusId = '019af08a-c27b-7074-8aac-95315d1ef3fd'
const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
const deps = { dnsLookup: publicDns }

/** A `fetch` stand-in, with the `preconnect` Bun's type wants. */
const fakeFetch = (impl: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>) =>
  Object.assign(impl, { preconnect: () => {} }) as unknown as typeof fetch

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

  const add = (providerConnectionId: string, models: Parameters<typeof createOrgModels>[1]['models']) =>
    createOrgModels(db, { providerConnectionId, models, actorId })

  /** A stored price for an OpenAI model id, so a model can move onto it without sending prices. */
  const priceOpenAiModel = (model: string) =>
    db.insert(inferencePrices).values({
      provider: 'openai',
      model,
      inputNanoUsdPerToken: 1n,
      outputNanoUsdPerToken: 2n,
    })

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
      contextWindow: null,
    })
  })

  it('refuses a turned-off connection with a 409 and a removed one with a 404', async () => {
    const off = await createConnection('Off')
    await updateOrgProviderConnection(db, { id: off.id, enabled: false, actorId }, deps)
    const removed = await createConnection('Removed')
    await deleteOrgProviderConnection(db, { id: removed.id, actorId })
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
    expect(await listOrgModels(db)).toEqual([])
    expect(await events('org_model.created')).toEqual([])
  })

  it('renames, toggles, repoints and changes tool use, auditing only the four short fields', async () => {
    const connection = await createConnection()
    const [model] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
    await priceOpenAiModel('gpt-b')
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

  it('refuses turning a model on while its connection is off, and nothing else', async () => {
    const connection = await createConnection()
    const [model] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
    await updateOrgModel(db, { id: model.id, patch: { enabled: false }, actorId })
    await updateOrgProviderConnection(db, { id: connection.id, enabled: false, actorId }, deps)
    const updates = await events('org_model.updated')
    expect(
      await thrown(() => updateOrgModel(db, { id: model.id, patch: { enabled: true, name: 'B' }, actorId })),
    ).toMatchObject({ statusCode: 409, body: { code: 'ORG_MODEL_CONNECTION_DISABLED' } })
    expect((await listOrgModels(db))[0]).toMatchObject({ name: 'A', enabled: false })
    expect(await events('org_model.updated')).toHaveLength(updates.length)
    // An unchanged off model, and its other fields, stay editable.
    expect(
      await updateOrgModel(db, {
        id: model.id,
        patch: { enabled: false, name: 'C', visibility: 'everyone', prices: { input: 3, output: 4 } },
        actorId,
      }),
    ).toMatchObject({ name: 'C', enabled: false, visibility: 'everyone', prices: { input: 3, output: 4 } })
    await updateOrgProviderConnection(db, { id: connection.id, enabled: true, actorId }, deps)
    expect(await updateOrgModel(db, { id: model.id, patch: { enabled: true }, actorId })).toMatchObject({
      enabled: true,
    })
  })

  it('lets a model be turned off and removed while its connection is off', async () => {
    const connection = await createConnection()
    const [model, other] = await add(connection.id, [
      { model: 'gpt-a', name: 'A' },
      { model: 'gpt-b', name: 'B' },
    ])
    await updateOrgProviderConnection(db, { id: connection.id, enabled: false, actorId }, deps)
    expect(await updateOrgModel(db, { id: model.id, patch: { enabled: false }, actorId })).toMatchObject({
      enabled: false,
    })
    await deleteOrgModel(db, { id: other.id, actorId })
    expect((await listOrgModels(db)).map(({ name }) => name)).toEqual(['A'])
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

  it('runs an admin model on the deployment Anthropic connection: listed, priced by its key and callable', async () => {
    const connectionId = await seedDeploymentConnection(db, { provider: 'anthropic', key })
    const [added] = await add(connectionId, [{ model: 'claude-x', name: 'X' }])
    expect(added).toMatchObject({ providerConnectionId: connectionId, provider: 'anthropic', prices: null })
    expect((await listOrgModels(db)).map(({ id }) => id)).toEqual([added.id])
    expect(
      await resolveModelForCall(
        db,
        { rowId: added.id, wire: 'claude-x', confidential: false },
        member,
        async () => true,
      ),
    ).toMatchObject({
      state: 'ready',
      identity: { provider: 'anthropic', model: 'claude-x' },
    })
  })

  it('lists, edits and removes a built-in row like any other, with its visibility and price', async () => {
    await seedManagedModels(db)
    const opus = (await listOrgModels(db)).find(({ id }) => id === opusId)
    expect(opus).toMatchObject({
      name: 'Opus 5.5',
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      visibility: 'everyone',
      connectionEnabled: true,
      prices: { input: expect.any(Number), output: expect.any(Number) },
    })
    expect(
      await updateOrgModel(db, { id: opusId, patch: { name: 'Opus', visibility: 'members' }, actorId }),
    ).toMatchObject({
      name: 'Opus',
      visibility: 'members',
    })
    await deleteOrgModel(db, { id: opusId, actorId })
    expect((await listOrgModels(db)).some(({ id }) => id === opusId)).toBe(false)
  })

  it('lists a built-in row with no connection as off, and edits it without prices', async () => {
    await db.insert(orgModel).values({
      id: 'no-key',
      orgId: getCurrentOrganizationId(),
      origin: 'deployment',
      catalogModel: 'no-key',
      name: 'No key',
      model: 'm',
    })
    expect((await listOrgModels(db)).find(({ id }) => id === 'no-key')).toMatchObject({
      providerConnectionId: null,
      connectionName: null,
      provider: null,
      connectionEnabled: false,
      prices: null,
    })
    expect(await updateOrgModel(db, { id: 'no-key', patch: { model: 'm2' }, actorId })).toMatchObject({ model: 'm2' })
    expect(
      await thrown(() => updateOrgModel(db, { id: 'no-key', patch: { prices: { input: 1, output: 2 } }, actorId })),
    ).toMatchObject({ statusCode: 422, body: { code: 'ORG_INVALID_REQUEST' } })
  })

  it('does not let a seeded Tinfoil row with no connection change its model id', async () => {
    await db.insert(orgModel).values({
      id: 'no-key-tinfoil',
      orgId: getCurrentOrganizationId(),
      origin: 'deployment',
      catalogModel: 'glm-5-3',
      name: 'GLM',
      model: 'glm-5-3',
      isConfidential: true,
    })
    expect(
      await thrown(() => updateOrgModel(db, { id: 'no-key-tinfoil', patch: { model: 'other' }, actorId })),
    ).toMatchObject({ statusCode: 422, body: { code: 'ORG_INVALID_REQUEST' } })
  })

  const tinfoilConnection = async () => {
    const [row] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.provider, 'tinfoil'))
    return row
  }

  describe('restore', () => {
    it('restores the most recent removal of an admin row with its id, name and visibility', async () => {
      const connection = await createConnection()
      const [first] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', visibility: 'everyone' }],
        actorId,
      })
      await deleteOrgModel(db, { id: first.id, actorId })
      const [restored] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'Other name', visibility: 'members' }],
        actorId,
      })
      expect(restored).toMatchObject({ id: first.id, name: 'A', visibility: 'everyone', enabled: true })
      expect(await db.select().from(orgModel).where(eq(orgModel.model, 'gpt-a'))).toHaveLength(1)
      expect((await events('org_model.created')).map((event) => event.metadata)).toEqual([
        expect.objectContaining({ name: 'A' }),
        expect.objectContaining({ name: 'A', restored: true }),
      ])
    })

    it('restores the later of two removed rows, and turns a disabled one back on', async () => {
      const connection = await createConnection()
      const [older] = await add(connection.id, [{ model: 'gpt-a', name: 'Older' }])
      await deleteOrgModel(db, { id: older.id, actorId })
      const newer = crypto.randomUUID()
      await db.insert(orgModel).values({
        id: newer,
        orgId: getCurrentOrganizationId(),
        providerConnectionId: connection.id,
        name: 'Newer',
        model: 'gpt-a',
        enabled: false,
        deletedAt: new Date(Date.now() + 1000),
      })
      const [restored] = await add(connection.id, [{ model: 'gpt-a', name: 'x' }])
      expect(restored).toMatchObject({ id: newer, name: 'Newer', enabled: true })
    })

    it('restores seeded Opus on the deployment Anthropic connection with its id, slug and settings', async () => {
      await seedManagedModels(db)
      const [anthropic] = await db
        .select()
        .from(orgProviderConnection)
        .where(eq(orgProviderConnection.provider, 'anthropic'))
      await deleteOrgModel(db, { id: opusId, actorId })
      const [restored] = await add(anthropic.id, [{ model: 'claude-opus-5-5', name: 'Whatever' }])
      expect(restored).toMatchObject({ id: opusId, name: 'Opus 5.5', visibility: 'everyone' })
      const [row] = await db.select().from(orgModel).where(eq(orgModel.id, opusId))
      expect(row).toMatchObject({
        catalogModel: 'opus-5-5',
        origin: 'deployment',
        deletedAt: null,
        maxOutputTokens: 128_000,
      })
    })

    it('restores a seeded Tinfoil row picked from its catalog', async () => {
      await seedManagedModels(db)
      const tinfoil = await tinfoilConnection()
      const [target] = await db.select().from(orgModel).where(eq(orgModel.providerConnectionId, tinfoil.id))
      await deleteOrgModel(db, { id: target.id, actorId })
      const [restored] = await add(tinfoil.id, [{ model: target.model ?? '', name: 'x' }])
      expect(restored).toMatchObject({ id: target.id, name: target.name, enabled: true })
    })
  })

  describe('Tinfoil', () => {
    /** A sealed transport whose enclave serves `body` at `/models`. */
    const enclaveListing = (body: unknown, status = 200) => {
      const seen: string[] = []
      const fetchFn = fakeFetch(async (input) => {
        seen.push(new Request(input).url)
        return Response.json(body, { status })
      })
      return { seen, transport: { fetch: fetchFn, baseURL: 'https://enclave.invalid/v1/' } }
    }

    it("lists the enclave's chat models with their list prices, context windows and image support", async () => {
      await seedManagedModels(db)
      const tinfoil = await tinfoilConnection()
      const { seen, transport } = enclaveListing({
        data: [
          {
            id: 'qwen-vl',
            name: 'Qwen VL',
            type: 'chat',
            multimodal: true,
            context_window: 128_000,
            pricing: { inputTokenPricePer1M: 1.5, outputTokenPricePer1M: 4, cachedInputTokenPricePer1M: 0.2 },
          },
          {
            id: 'llama-free',
            type: 'chat',
            pricing: { inputTokenPricePer1M: 0, outputTokenPricePer1M: 0 },
          },
          { id: 'whisper', type: 'audio' },
          { id: 'llama-guard', type: 'safety' },
          { id: 'old-chat', type: 'chat', deprecated: true },
          { id: 'no-type' },
          { id: 'tiny-window', type: 'chat', context_window: 1 },
          { id: 'long-name', type: 'chat', name: 'N'.repeat(101) },
          { id: 'pricey', type: 'chat', pricing: { inputTokenPricePer1M: 2_000_000, outputTokenPricePer1M: 1 } },
          { name: 'no id', type: 'chat' },
        ],
      })
      expect(await listOrgModelCatalog(db, tinfoil.id, { confidentialTransport: transport })).toEqual({
        ok: true,
        items: [
          { id: 'llama-free', prices: { input: 0, output: 0, cacheRead: null } },
          {
            id: 'qwen-vl',
            name: 'Qwen VL',
            supportsImages: true,
            contextWindow: 128_000,
            prices: { input: 1.5, output: 4, cacheRead: 0.2 },
          },
        ],
      })
      expect(seen).toEqual(['https://enclave.invalid/v1/models'])
    })

    it('reads a failed or malformed enclave listing as a failure reason', async () => {
      await seedManagedModels(db)
      const tinfoil = await tinfoilConnection()
      const list = (transport: { fetch: typeof fetch; baseURL: string }) =>
        listOrgModelCatalog(db, tinfoil.id, { confidentialTransport: transport })
      expect(await list(enclaveListing({}, 401).transport)).toEqual({ ok: false, reason: 'auth' })
      expect(await list(enclaveListing({ data: 'nope' }).transport)).toEqual({
        ok: false,
        reason: 'upstream_error',
      })
      const failing = fakeFetch(async () => {
        throw new Error('attestation failed')
      })
      expect(await list({ fetch: failing, baseURL: 'https://enclave.invalid/v1' })).toEqual({
        ok: false,
        reason: 'connection',
      })
    })

    it('reads a transport that never attests as a connection failure at the deadline', async () => {
      const hung = () => new Promise<{ fetch: typeof fetch; baseURL: string }>(() => {})
      const started = performance.now()
      const result = await fetchConfidentialModelCatalog(hung, 50)
      expect(result).toEqual({ ok: false, reason: 'connection' })
      expect(performance.now() - started).toBeLessThan(2000)
    })

    it('takes the listed context window when it restores a removed row', async () => {
      await seedManagedModels(db)
      const tinfoil = await tinfoilConnection()
      const [first] = await add(tinfoil.id, [{ model: 'qwen-vl', name: 'Qwen VL', contextWindow: 32_000 }])
      await deleteOrgModel(db, { id: first.id, actorId })
      await add(tinfoil.id, [{ model: 'qwen-vl', name: 'Qwen VL', contextWindow: 64_000 }])
      const [row] = await db.select().from(orgModel).where(eq(orgModel.id, first.id))
      expect(row.contextWindow).toBe(64_000)
      const [, restored] = await events('org_model.created')
      expect(restored.metadata).toMatchObject({ restored: true, contextWindow: 64_000 })
    })

    it('adds any model id as a confidential row, with the context window sent', async () => {
      await seedManagedModels(db)
      const tinfoil = await tinfoilConnection()
      const [added] = await createOrgModels(db, {
        providerConnectionId: tinfoil.id,
        models: [{ model: 'qwen-vl', name: 'Qwen VL', contextWindow: 128_000 }],
        actorId,
      })
      const [row] = await db.select().from(orgModel).where(eq(orgModel.id, added.id))
      expect(row).toMatchObject({ model: 'qwen-vl', isConfidential: true, contextWindow: 128_000, origin: 'admin' })
      const [event] = await events('org_model.created')
      expect(event.metadata).toMatchObject({ model: 'qwen-vl', contextWindow: 128_000 })
    })

    describe('Test model', () => {
      const sseReply = (chunks: string[]) =>
        new Response(chunks.map((chunk) => `data: ${chunk}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      const sealedTransport = (respond: (request: Request) => Response) => {
        const seen: Request[] = []
        const fetchFn = fakeFetch(async (input, init) => {
          const request = new Request(input, init)
          seen.push(request)
          return respond(request)
        })
        return { seen, transport: { fetch: fetchFn, baseURL: 'https://enclave.invalid/v1' } }
      }

      it('calls the model through the sealed transport with the stored key', async () => {
        await seedManagedModels(db)
        const tinfoil = await tinfoilConnection()
        const { seen, transport } = sealedTransport(() =>
          sseReply(['{"choices":[{"delta":{"content":"OK"}}]}', '[DONE]']),
        )
        const result = await testOrgModel(
          db,
          { providerConnectionId: tinfoil.id, model: 'glm-5-3' },
          { confidentialTransport: transport },
        )
        expect(result).toEqual({ ok: true, toolSupport: 'supported' })
        expect(seen[0].url).toBe('https://enclave.invalid/v1/chat/completions')
        expect(seen[0].headers.get('authorization')).toStartWith('Bearer ')
      })

      it("maps a failing sealed call like another provider's test result", async () => {
        await seedManagedModels(db)
        const tinfoil = await tinfoilConnection()
        const { transport } = sealedTransport(() => new Response('{}', { status: 401 }))
        expect(
          await testOrgModel(
            db,
            { providerConnectionId: tinfoil.id, model: 'glm-5-3' },
            { confidentialTransport: transport },
          ),
        ).toEqual({ ok: false, reason: 'auth' })
      })
    })

    it('does not let a row change its model id, but takes other edits and the same id', async () => {
      await seedManagedModels(db)
      const tinfoil = await tinfoilConnection()
      const [row] = await db.select().from(orgModel).where(eq(orgModel.providerConnectionId, tinfoil.id))
      expect(await thrown(() => updateOrgModel(db, { id: row.id, patch: { model: 'other' }, actorId }))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      expect(
        await updateOrgModel(db, { id: row.id, patch: { model: row.model ?? '', name: 'Renamed' }, actorId }),
      ).toMatchObject({ name: 'Renamed', model: row.model })
    })
  })

  describe('prices and visibility', () => {
    const priceOf = async (provider: string, model: string) => {
      const [row] = await db
        .select()
        .from(inferencePrices)
        .where(and(eq(inferencePrices.provider, provider), eq(inferencePrices.model, model)))
      return row
    }

    it('converts USD per 1M tokens to nano per token and back', async () => {
      expect(usdPerMTokToNano(3)).toBe(3000n)
      expect(usdPerMTokToNano(0.1)).toBe(100n)
      expect(usdPerMTokToNano(0)).toBe(0n)
      expect(nanoToUsdPerMTok(15_000n)).toBe(15)
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 2.5, output: 10, cacheRead: 0.25 } }],
        actorId,
      })
      expect(await priceOf('openai', 'gpt-a')).toMatchObject({
        inputNanoUsdPerToken: 2500n,
        outputNanoUsdPerToken: 10_000n,
        cacheReadNanoUsdPerToken: 250n,
      })
      expect(model.prices).toEqual({ input: 2.5, output: 10, cacheRead: 0.25 })
    })

    it('takes visibility on a new row, defaulting to members only', async () => {
      const connection = await createConnection()
      const items = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [
          { model: 'gpt-a', name: 'A' },
          { model: 'gpt-b', name: 'B', visibility: 'everyone' },
        ],
        actorId,
      })
      expect(items.map(({ visibility }) => visibility)).toEqual(['members', 'everyone'])
    })

    it('never overwrites a price the request does not send, on a skipped or a restored row', async () => {
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 1, output: 2, cacheRead: 0.5 } }],
        actorId,
      })
      await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
      await deleteOrgModel(db, { id: model.id, actorId })
      const [restored] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
      expect(restored.prices).toEqual({ input: 1, output: 2, cacheRead: 0.5 })
      // A same-key row on another connection of the provider type shares the one price.
      const other = await createConnection('Other')
      const [twin] = await add(other.id, [{ model: 'gpt-a', name: 'A2' }])
      expect(twin.prices).toEqual({ input: 1, output: 2, cacheRead: 0.5 })
    })

    it('keeps the stored cache read when one is omitted, and writes only what changed, audited', async () => {
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 1, output: 2, cacheRead: 0.5 } }],
        actorId,
      })
      const created = await events('org_model.updated')
      expect(created.map((event) => event.changes)).toEqual([
        { prices: { from: null, to: { input: 1, output: 2, cacheRead: 0.5 } } },
      ])
      await updateOrgModel(db, { id: model.id, patch: { prices: { input: 1, output: 2 } }, actorId })
      expect(await events('org_model.updated')).toHaveLength(1)
      const updated = await updateOrgModel(db, { id: model.id, patch: { prices: { input: 3, output: 2 } }, actorId })
      expect(updated.prices).toEqual({ input: 3, output: 2, cacheRead: 0.5 })
      const [, last] = await events('org_model.updated')
      expect(last.changes).toEqual({
        prices: { from: { input: 1, output: 2, cacheRead: 0.5 }, to: { input: 3, output: 2, cacheRead: 0.5 } },
      })
    })

    it('clears a stored cache read on an explicit null', async () => {
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 1, output: 2, cacheRead: 0.5 } }],
        actorId,
      })
      const cleared = await updateOrgModel(db, {
        id: model.id,
        patch: { prices: { input: 1, output: 2, cacheRead: null } },
        actorId,
      })
      expect(cleared.prices).toEqual({ input: 1, output: 2, cacheRead: null })
    })

    it('leaves a null cache read null when none was ever sent, and 0 means free', async () => {
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 0, output: 0 } }],
        actorId,
      })
      expect(model.prices).toEqual({ input: 0, output: 0, cacheRead: null })
    })

    it('writes the price on the new key after a model id change, and audits visibility', async () => {
      const connection = await createConnection()
      const [model] = await add(connection.id, [{ model: 'gpt-a', name: 'A' }])
      const updated = await updateOrgModel(db, {
        id: model.id,
        patch: { model: 'gpt-b', visibility: 'everyone', prices: { input: 4, output: 8 } },
        actorId,
      })
      expect(updated).toMatchObject({ model: 'gpt-b', visibility: 'everyone', prices: { input: 4, output: 8 } })
      expect(await priceOf('openai', 'gpt-a')).toBeUndefined()
      const [event] = await events('org_model.updated')
      expect(event.changes).toMatchObject({ visibility: { from: 'members', to: 'everyone' } })
    })

    it('refuses a model id change onto an unpriced id without prices, and leaves the old id and prices alone', async () => {
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 1, output: 2 } }],
        actorId,
      })
      expect(
        await thrown(() => updateOrgModel(db, { id: model.id, patch: { model: 'gpt-b' }, actorId })),
      ).toMatchObject({
        statusCode: 400,
        body: { code: 'ORG_MODEL_PRICE_REQUIRED' },
      })
      expect((await listOrgModels(db)).find(({ id }) => id === model.id)).toMatchObject({
        model: 'gpt-a',
        prices: { input: 1, output: 2 },
      })
      expect(await priceOf('openai', 'gpt-b')).toBeUndefined()
      expect(await events('org_model.updated')).toHaveLength(1)
    })

    it('moves a model onto an id that is already priced without touching that price', async () => {
      const connection = await createConnection()
      const [model] = await createOrgModels(db, {
        providerConnectionId: connection.id,
        models: [{ model: 'gpt-a', name: 'A', prices: { input: 1, output: 2 } }],
        actorId,
      })
      await priceOpenAiModel('gpt-b')
      const auditedBefore = (await events('org_model.updated')).length
      const moved = await updateOrgModel(db, { id: model.id, patch: { model: 'gpt-b' }, actorId })
      expect(moved).toMatchObject({ model: 'gpt-b', prices: { input: 0.001, output: 0.002 } })
      expect(await events('org_model.updated')).toHaveLength(auditedBefore + 1)
      expect(await priceOf('openai', 'gpt-b')).toMatchObject({ inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 2n })
    })

    it('lists the price rows of a connection provider type in USD per 1M tokens', async () => {
      await seedManagedModels(db)
      const [anthropic] = await db
        .select()
        .from(orgProviderConnection)
        .where(eq(orgProviderConnection.provider, 'anthropic'))
      const { items } = await listOrgModelPrices(db, anthropic.id)
      const opus = items.find(({ model }) => model === 'claude-opus-5-5')
      const [stored] = await db
        .select()
        .from(inferencePrices)
        .where(and(eq(inferencePrices.provider, 'anthropic'), eq(inferencePrices.model, 'claude-opus-5-5')))
      expect(opus).toEqual({
        model: 'claude-opus-5-5',
        input: Number(stored.inputNanoUsdPerToken) / 1000,
        output: Number(stored.outputNanoUsdPerToken) / 1000,
        cacheRead: stored.cacheReadNanoUsdPerToken === null ? null : Number(stored.cacheReadNanoUsdPerToken) / 1000,
      })
      expect(items.every(({ model }) => typeof model === 'string')).toBe(true)
    })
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
    await priceOpenAiModel('gpt-c')
    expect(await updateOrgModel(db, { id: a.id, patch: { model: 'gpt-c' }, actorId })).toMatchObject({
      model: 'gpt-c',
      imageSupport: null,
    })
  })

  describe('resolveModelForCall', () => {
    const resolve = (
      wire: string,
      isMember = true,
      isAnonymous = false,
      rowId: string | null = null,
      confidential = false,
    ) => resolveModelForCall(db, { rowId, wire, confidential }, { id: 'caller', isAnonymous }, async () => isMember)

    it('resolves a seeded slug with the bundled window and the model identity', async () => {
      await seedManagedModels(db)
      expect(await resolve('opus-5-5')).toMatchObject({
        state: 'ready',
        identity: { provider: 'anthropic', model: 'claude-opus-5-5' },
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
      })
      expect(await resolve('glm-5-3', true, false, null, true)).toMatchObject({
        state: 'ready',
        identity: { provider: 'tinfoil', model: 'glm-5-3' },
        contextWindow: 131072,
      })
    })

    it('runs a legacy Tinfoil slug on the deployment connection with the largest bundled window', async () => {
      await seedManagedModels(db)
      expect(await resolve('glm-5-2')).toMatchObject({
        state: 'ready',
        row: null,
        identity: { provider: 'tinfoil', model: 'glm-5-2' },
        contextWindow: 1_048_576,
        maxOutputTokens: 1_048_576,
      })
    })

    it('answers unknown for a name that matches nothing, whether or not the header names a row', async () => {
      await seedManagedModels(db)
      expect(await resolve('no-such-model')).toEqual({ state: 'unknown' })
      expect(await resolve('no-such-model', true, false, 'no-such-id')).toEqual({ state: 'unknown' })
    })

    it('falls through to the body when the header names no row', async () => {
      await seedManagedModels(db)
      expect(await resolve('opus-5-5', true, false, 'no-such-id')).toMatchObject({
        state: 'ready',
        row: { id: opusId },
      })
      expect(await resolve('opus-5-5', true, false, 'x'.repeat(300))).toMatchObject({ state: 'ready' })
    })

    it('resolves the seeded Opus row by its header whatever id the body carries', async () => {
      await seedManagedModels(db)
      for (const wire of ['opus-5-5', 'claude-opus-5-5']) {
        expect(await resolve(wire, true, false, opusId)).toMatchObject({
          state: 'ready',
          row: { id: opusId },
          identity: { provider: 'anthropic', model: 'claude-opus-5-5' },
        })
      }
    })

    it('lets the header win over a row that shares the body upstream id, and orders the rest deterministically', async () => {
      const first = await createConnection('First')
      const second = await createConnection('Second')
      const [older] = await add(first.id, [{ model: 'gpt-x', name: 'Older' }])
      const [newer] = await add(second.id, [{ model: 'gpt-x', name: 'Newer' }])
      await db
        .update(orgModel)
        .set({ createdAt: new Date('2020-01-01T00:00:00Z') })
        .where(eq(orgModel.id, older.id))
      expect(await resolve('gpt-x', true, false, newer.id)).toMatchObject({ row: { id: newer.id } })
      expect(await resolve('gpt-x')).toMatchObject({ row: { id: older.id } })
      expect(await resolve('gpt-x')).toMatchObject({ row: { id: older.id } })
    })

    it('scopes a call to the provider it names, so a same-id row on another connection is not picked', async () => {
      await seedManagedModels(db)
      const openai = await createConnection('OpenAI')
      const [openaiRow] = await add(openai.id, [
        { model: 'gpt-oss-120b', name: 'GPT OSS (OpenAI)', prices: { input: 1, output: 1 } },
      ])
      await db
        .update(orgModel)
        .set({ createdAt: new Date('2020-01-01T00:00:00Z') })
        .where(eq(orgModel.id, openaiRow.id))
      const [tinfoilRow] = await add((await tinfoilConnection()).id, [
        { model: 'gpt-oss-120b', name: 'GPT OSS (Tinfoil)', prices: { input: 1, output: 1 } },
      ])
      const call = { rowId: null, wire: 'gpt-oss-120b', confidential: false }
      const user = { id: 'caller', isAnonymous: false }
      expect(await resolveModelForCall(db, call, user, async () => true)).toMatchObject({
        identity: { provider: 'openai' },
      })
      expect(await resolveModelForCall(db, { ...call, confidential: true }, user, async () => true)).toMatchObject({
        row: { id: tinfoilRow.id },
        identity: { provider: 'tinfoil' },
      })
    })

    it('does not let an older Tinfoil row shadow a same-id row on another connection', async () => {
      await seedManagedModels(db)
      const [tinfoilRow] = await add((await tinfoilConnection()).id, [{ model: 'gpt-oss-120b', name: 'Tinfoil' }])
      await db
        .update(orgModel)
        .set({ createdAt: new Date('2020-01-01T00:00:00Z') })
        .where(eq(orgModel.id, tinfoilRow.id))
      const openai = await createConnection('OpenAI')
      const [openaiRow] = await add(openai.id, [{ model: 'gpt-oss-120b', name: 'OpenAI' }])
      const call = { rowId: null, wire: 'gpt-oss-120b' }
      const user = { id: 'caller', isAnonymous: false }
      expect(await resolveModelForCall(db, { ...call, confidential: false }, user, async () => true)).toMatchObject({
        row: { id: openaiRow.id },
        identity: { provider: 'openai' },
      })
      expect(await resolveModelForCall(db, { ...call, confidential: true }, user, async () => true)).toMatchObject({
        row: { id: tinfoilRow.id },
      })
    })

    it('prefers a seeded row to an admin one on the same upstream id', async () => {
      await seedManagedModels(db)
      const connection = await createOrgProviderConnection(
        db,
        { provider: 'anthropic', name: 'Mine', apiKey: key, actorId },
        deps,
      )
      const [admin] = await add(connection.id, [{ model: 'claude-opus-5-5', name: 'Mine' }])
      expect(await resolve('claude-opus-5-5')).toMatchObject({ row: { id: opusId } })
      expect(await resolve('claude-opus-5-5', true, false, admin.id)).toMatchObject({ row: { id: admin.id } })
    })

    it('answers unavailable for a removed seeded model named by its header or its slug', async () => {
      await seedManagedModels(db)
      await db.update(orgModel).set({ deletedAt: new Date() }).where(eq(orgModel.id, opusId))
      expect(await resolve('opus-5-5', true, false, opusId)).toEqual({ state: 'unavailable' })
      expect(await resolve('opus-5-5')).toEqual({ state: 'unavailable' })
    })

    it('limits a members-only model named by its header to members', async () => {
      const connection = await createConnection()
      const [model] = await add(connection.id, [{ model: 'gpt-x', name: 'X' }])
      await db.update(orgModel).set({ visibility: 'members' }).where(eq(orgModel.id, model.id))
      expect(await resolve('gpt-x', true, false, model.id)).toMatchObject({ state: 'ready' })
      expect(await resolve('gpt-x', false, false, model.id)).toEqual({ state: 'unavailable' })
    })

    it('answers unavailable for a seeded model that is off, or whose connection is off', async () => {
      await seedManagedModels(db)
      await db.update(orgModel).set({ enabled: false }).where(eq(orgModel.catalogModel, 'glm-5-3'))
      await db
        .update(orgProviderConnection)
        .set({ enabled: false })
        .where(eq(orgProviderConnection.provider, 'anthropic'))
      expect(await resolve('glm-5-3', true, false, null, true)).toEqual({ state: 'unavailable' })
      expect(await resolve('opus-5-5')).toEqual({ state: 'unavailable' })
    })

    it('limits a members-only model to members, anonymous callers included', async () => {
      await seedManagedModels(db)
      await db.update(orgModel).set({ visibility: 'members' }).where(eq(orgModel.catalogModel, 'opus-5-5'))
      expect(await resolve('opus-5-5', true)).toMatchObject({ state: 'ready' })
      expect(await resolve('opus-5-5', false)).toEqual({ state: 'unavailable' })
      expect(await resolve('opus-5-5', true, true)).toEqual({ state: 'unavailable' })
      expect(await resolve('glm-5-3', false, true, null, true)).toMatchObject({ state: 'ready' })
    })

    it('falls back to the largest bundled window and the window as the output limit for an admin model', async () => {
      const connection = await createConnection()
      const [model] = await add(connection.id, [{ model: 'gpt-x', name: 'X' }])
      expect(await resolve('gpt-x', true, false, model.id)).toMatchObject({
        state: 'ready',
        identity: { provider: 'openai', model: 'gpt-x' },
        contextWindow: 1_048_576,
        maxOutputTokens: 1_048_576,
      })
      await db.update(orgModel).set({ contextWindow: 32_000, maxOutputTokens: 4_000 }).where(eq(orgModel.id, model.id))
      expect(await resolve('gpt-x', true, false, model.id)).toMatchObject({
        contextWindow: 32_000,
        maxOutputTokens: 4_000,
      })
    })
  })
})
