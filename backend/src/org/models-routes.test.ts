/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgProviderConnection, user } from '@/db/schema'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { createFakeOrgModelProvider } from '@/test-utils/fake-org-model-provider'
import { grantTestAdmin } from '@/test-utils/identity'
import { seedOrgModels } from '@/org/seed-models'
import { defaultModels } from '@shared/defaults/models'
import type { OrgProviderConnection } from '@shared/org-connections'
import type { OrgModel, OrgModelPricesResponse } from '@shared/org-models'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

const key = 'sk-test-org-model-routes-0123'
const storedUrl = 'https://models.test/v1'

describe('/v1/admin/org-models', () => {
  let harness: TestAppHandle
  let userId: string
  let consoleSpies: ConsoleSpies
  let provider: ReturnType<typeof createFakeOrgModelProvider>

  beforeEach(async () => {
    provider = createFakeOrgModelProvider(key)
    harness = await createAdminTestApp({
      fetchFn: provider.fetchFn,
      dnsLookup: async (host) => [{ address: host === 'elsewhere.test' ? '5.6.7.8' : '1.2.3.4', family: 4 }],
    })
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
    consoleSpies = setupConsoleSpy()
  })

  afterEach(async () => {
    const logged = [consoleSpies.log, consoleSpies.info, consoleSpies.warn, consoleSpies.error]
      .flatMap((spy) => spy.mock.calls.flat())
      .map((value) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))))
      .join(' ')
    consoleSpies.restore()
    await harness.cleanup()
    expect(logged).not.toContain(key)
  })

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const call = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    headers: Record<string, string> = authHeaders(harness.bearerToken),
  ) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )

  const createConnection = async (provider: 'custom' | 'anthropic' = 'custom') => {
    const response = await call(
      'POST',
      'org-connections',
      provider === 'custom'
        ? { provider, name: 'Models', url: storedUrl, apiKey: key }
        : { provider, name: 'A', apiKey: key },
    )
    expect(response.status).toBe(200)
    return (await response.json()) as OrgProviderConnection
  }

  const addModel = async (providerConnectionId: string, model = 'model-a') => {
    const response = await call('POST', 'org-models', { providerConnectionId, models: [{ model, name: 'Model A' }] })
    expect(response.status).toBe(200)
    return ((await response.json()) as { items: OrgModel[] }).items[0]
  }

  it('needs a session, then the admin role', async () => {
    expect((await call('GET', 'org-models', undefined, {})).status).toBe(401)
    for (const [method, path, body] of [
      ['GET', 'org-models', undefined],
      ['POST', 'org-models', { providerConnectionId: 'c', models: [{ model: 'm', name: 'M' }] }],
      ['GET', 'org-models/catalog?providerConnectionId=c', undefined],
      ['GET', 'org-models/prices?providerConnectionId=c', undefined],
      ['POST', 'org-models/test', { providerConnectionId: 'c', model: 'm' }],
      ['PATCH', 'org-models/m', { name: 'M' }],
      ['DELETE', 'org-models/m', undefined],
    ] as const) {
      const response = await call(method, path, body)
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    }
  })

  describe('default model', () => {
    const listed = async () => (await call('GET', 'org-models')).json()

    it('names no default and no fallback with an empty lineup', async () => {
      await makeAdmin()
      expect(await listed()).toEqual({ items: [], pickedModelId: null, defaultModelId: null, fallbackModelId: null })
    })

    it('names the first served model as the default and the next as its fallback', async () => {
      await makeAdmin()
      await seedOrgModels(harness.db)
      expect(await listed()).toMatchObject({
        pickedModelId: null,
        defaultModelId: defaultModels[0].id,
        fallbackModelId: defaultModels[1].id,
      })
    })

    it('names the pick as the default and the first other model as its fallback', async () => {
      await makeAdmin()
      await seedOrgModels(harness.db)
      expect((await call('PATCH', 'policies', { default_model_id: defaultModels[1].id })).status).toBe(200)
      expect(await listed()).toMatchObject({
        pickedModelId: defaultModels[1].id,
        defaultModelId: defaultModels[1].id,
        fallbackModelId: defaultModels[0].id,
      })
    })
  })

  it('adds, lists, edits and removes a model, never answering with the key or the URL', async () => {
    await makeAdmin()
    const connection = await createConnection()
    const model = await addModel(connection.id)
    expect(model).toMatchObject({ name: 'Model A', model: 'model-a', connectionName: 'Models', provider: 'custom' })
    const listText = await (await call('GET', 'org-models')).text()
    expect(JSON.parse(listText).items).toMatchObject([{ id: model.id }])
    const patched = await call('PATCH', `org-models/${model.id}`, { enabled: false })
    expect(await patched.json()).toMatchObject({ enabled: false })
    for (const text of [listText, JSON.stringify(model)]) {
      expect(text).not.toContain(key)
      expect(text).not.toContain(storedUrl)
      expect(text).not.toContain('"value"')
      expect(text).not.toContain('"apiKey"')
      expect(text).not.toContain('"url"')
    }
    expect((await call('DELETE', `org-models/${model.id}`)).status).toBe(204)
    expect((await (await call('GET', 'org-models')).json()).items).toEqual([])
    const gone = await call('PATCH', `org-models/${model.id}`, { name: 'Back' })
    expect(gone.status).toBe(404)
    expect(await gone.json()).toMatchObject({ code: 'ORG_MODEL_NOT_FOUND' })
  })

  it("sets prices and visibility on add and edit, and lists a provider type's price rows", async () => {
    await makeAdmin()
    const connection = await createConnection()
    const added = await call('POST', 'org-models', {
      providerConnectionId: connection.id,
      models: [{ model: 'priced', name: 'P', visibility: 'everyone', prices: { input: 1.5, output: 6 } }],
    })
    const [model] = ((await added.json()) as { items: OrgModel[] }).items
    expect(model).toMatchObject({ visibility: 'everyone', prices: { input: 1.5, output: 6, cacheRead: null } })
    const patched = await call('PATCH', `org-models/${model.id}`, {
      visibility: 'members',
      prices: { input: 2, output: 6, cacheRead: 0.2 },
    })
    expect(await patched.json()).toMatchObject({
      visibility: 'members',
      prices: { input: 2, output: 6, cacheRead: 0.2 },
    })
    const prices = await call('GET', `org-models/prices?providerConnectionId=${connection.id}`)
    expect(prices.status).toBe(200)
    expect(((await prices.json()) as OrgModelPricesResponse).items).toContainEqual({
      model: 'priced',
      input: 2,
      output: 6,
      cacheRead: 0.2,
    })
    expect((await call('GET', 'org-models/prices?providerConnectionId=missing')).status).toBe(404)
  })

  it('refuses a negative price, a price with no output and an unknown visibility', async () => {
    await makeAdmin()
    const connection = await createConnection()
    const model = await addModel(connection.id)
    for (const body of [{ prices: { input: -1, output: 2 } }, { prices: { input: 1 } }, { visibility: 'public' }]) {
      expect((await call('PATCH', `org-models/${model.id}`, body)).status).toBe(422)
    }
  })

  it('refuses fields past their limits, a blank model id and an empty change', async () => {
    await makeAdmin()
    const connection = await createConnection()
    const model = await addModel(connection.id)
    for (const body of [
      { providerConnectionId: connection.id, models: [{ model: 'm', name: 'x'.repeat(101) }] },
      { providerConnectionId: connection.id, models: [{ model: 'm'.repeat(256), name: 'M' }] },
      { providerConnectionId: connection.id, models: [{ model: '   ', name: 'M' }] },
      { providerConnectionId: connection.id, models: [{ model: 'm', name: '' }] },
      { providerConnectionId: connection.id, models: [] },
      { providerConnectionId: connection.id, models: [{ model: 'm', name: 'M', contextWindow: 1 }] },
      { providerConnectionId: connection.id, models: [{ model: 'm', name: 'M', contextWindow: 3_000_000_000 }] },
      { providerConnectionId: 'c'.repeat(256), models: [{ model: 'm', name: 'M' }] },
    ]) {
      expect((await call('POST', 'org-models', body)).status).toBe(422)
    }
    for (const body of [{}, { name: 'x'.repeat(101) }, { model: '' }, { url: storedUrl }]) {
      expect((await call('PATCH', `org-models/${model.id}`, body)).status).toBe(422)
    }
    expect((await call('PATCH', `org-models/${'m'.repeat(256)}`, { name: 'M' })).status).toBe(422)
  })

  it('reads the catalog from the stored URL with the stored key', async () => {
    await makeAdmin()
    const connection = await createConnection()
    const response = await call('GET', `org-models/catalog?providerConnectionId=${connection.id}`)
    expect(await response.json()).toEqual({
      ok: true,
      items: [
        { id: 'model-a', name: 'Model A', supportsImages: true },
        { id: 'model-b', name: 'Model B' },
      ],
    })
    expect(provider.calls.map(({ host, path, method }) => ({ host, path, method }))).toEqual([
      { host: 'models.test', path: '/v1/models', method: 'GET' },
    ])
    expect(provider.calls[0].headers.get('authorization')).toBe(`Bearer ${key}`)
  })

  it('reads an Anthropic catalog with its own headers', async () => {
    await makeAdmin()
    const connection = await createConnection('anthropic')
    provider.calls.length = 0
    await call('GET', `org-models/catalog?providerConnectionId=${connection.id}`)
    const [request] = provider.calls
    expect(request.path).toBe('/v1/models')
    expect(request.headers.get('x-api-key')).toBe(key)
    expect(request.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(request.headers.get('authorization')).toBeNull()
  })

  it('tests a model with one tool, and reports a refused tool as unsupported after a retry without', async () => {
    await makeAdmin()
    const connection = await createConnection()
    const test = () => call('POST', 'org-models/test', { providerConnectionId: connection.id, model: 'model-a' })
    expect(await (await test()).json()).toEqual({ ok: true, toolSupport: 'supported' })
    const [first] = provider.calls
    expect(first).toMatchObject({ host: 'models.test', path: '/v1/chat/completions', redirect: 'manual' })
    expect(first.body).toMatchObject({ model: 'model-a', stream: true, tools: [expect.anything()] })
    // Reasoning models refuse `max_tokens` on Chat Completions; the test stops reading instead.
    expect(first.body).not.toHaveProperty('max_tokens')
    expect(first.headers.get('authorization')).toBe(`Bearer ${key}`)

    provider.calls.length = 0
    provider.state.mode = { kind: 'refuse-tools', status: 400 }
    expect(await (await test()).json()).toEqual({ ok: true, toolSupport: 'unsupported' })
    expect(provider.calls.map((request) => Boolean(request.body.tools))).toEqual([true, false])
  })

  it('needs a second refusal after a 5xx with tools before calling them unsupported', async () => {
    await makeAdmin()
    const connection = await createConnection()
    provider.state.mode = { kind: 'refuse-tools', status: 500 }
    const response = await call('POST', 'org-models/test', { providerConnectionId: connection.id, model: 'model-a' })
    expect(await response.json()).toEqual({ ok: true, toolSupport: 'unsupported' })
    expect(provider.calls.map((request) => Boolean(request.body.tools))).toEqual([true, false, true])
  })

  it('answers a failed test with a reason code and never the provider body', async () => {
    await makeAdmin()
    const connection = await createConnection()
    const cases = [
      [{ kind: 'status', status: 401 }, 'auth'],
      [{ kind: 'status', status: 404 }, 'not_found'],
      [{ kind: 'status', status: 429 }, 'rate_limit'],
      [{ kind: 'status', status: 503 }, 'upstream_error'],
      [{ kind: 'malformed' }, 'upstream_error'],
      [{ kind: 'stream-error' }, 'upstream_error'],
      [{ kind: 'break' }, 'upstream_error'],
      [{ kind: 'empty' }, 'upstream_error'],
      [{ kind: 'endless-error' }, 'upstream_error'],
    ] as const
    for (const [mode, reason] of cases) {
      provider.state.mode = mode
      const response = await call('POST', 'org-models/test', { providerConnectionId: connection.id, model: 'model-a' })
      const text = await response.text()
      expect(response.status).toBe(200)
      expect(JSON.parse(text)).toEqual({ ok: false, reason })
      expect(text).not.toContain(key)
    }
  })

  it('refuses a redirect as blocked, and the other origin gets no request', async () => {
    await makeAdmin()
    const connection = await createConnection()
    provider.state.mode = { kind: 'redirect' }
    for (const response of [
      await call('POST', 'org-models/test', { providerConnectionId: connection.id, model: 'model-a' }),
      await call('GET', `org-models/catalog?providerConnectionId=${connection.id}`),
    ]) {
      expect(await response.json()).toEqual({ ok: false, reason: 'blocked' })
    }
    expect(provider.calls.length).toBeGreaterThan(0)
    expect(provider.calls.every((request) => request.host === 'models.test')).toBe(true)
  })

  it('never sends the key to a URL it is not bound to', async () => {
    await makeAdmin()
    const connection = await createConnection()
    await harness.db
      .update(orgProviderConnection)
      .set({ url: 'https://elsewhere.test/v1' })
      .where(eq(orgProviderConnection.id, connection.id))
    for (const response of [
      await call('POST', 'org-models/test', { providerConnectionId: connection.id, model: 'model-a' }),
      await call('GET', `org-models/catalog?providerConnectionId=${connection.id}`),
    ]) {
      expect(response.status).toBe(409)
      const text = await response.text()
      expect(JSON.parse(text)).toMatchObject({ code: 'ORG_SECRET_URL_CHANGED' })
      expect(text).not.toContain(key)
    }
    expect(provider.calls).toEqual([])
  })

  it('answers an unknown connection with a 404', async () => {
    await makeAdmin()
    for (const response of [
      await call('POST', 'org-models/test', { providerConnectionId: 'none', model: 'model-a' }),
      await call('GET', 'org-models/catalog?providerConnectionId=none'),
    ]) {
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ code: 'ORG_CONNECTION_NOT_FOUND' })
    }
  })
})
