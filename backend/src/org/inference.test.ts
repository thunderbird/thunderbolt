/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import {
  organization,
  orgMembership,
  orgModel,
  orgProviderConnection,
  orgSecret,
  session as sessionTable,
  user,
} from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { createInferenceRoutes } from '@/inference/routes'
import { authHeaders } from '@/test-utils/e2e'
import { signTestToken } from '@/test-utils/auth-token'
import { createCapturingLogger } from '@/test-utils/capturing-logger'
import { createTestDb } from '@/test-utils/db'
import {
  createFakeOrgModelProvider,
  type FakeOrgModelMode,
  fakeUpstreamModelName,
} from '@/test-utils/fake-org-model-provider'
import { insertTestUsers } from '@/test-utils/identity'
import type { captureInferenceError } from '@/posthog/client'
import { inferenceModelIdHeader } from '@shared/inference-usage'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { createOrgProviderConnection, deleteOrgProviderConnection, updateOrgProviderConnection } from './connections'
import { createOrgModels, deleteOrgModel, updateOrgModel } from './models'

const key = 'sk-test-org-inference-0123'
const storedUrl = 'https://models.test/v1'
const dnsLookup = async (host: string) => [{ address: host === 'elsewhere.test' ? '5.6.7.8' : '1.2.3.4', family: 4 }]

describe('org model inference', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  let provider: ReturnType<typeof createFakeOrgModelProvider>
  let captured: ReturnType<typeof createCapturingLogger>
  let capture: ReturnType<typeof mock<typeof captureInferenceError>>
  let app: { handle: (request: Request) => Promise<Response> }
  const member = { id: 'member-1', isAnonymous: false }
  const memberToken = 'member-session-token'

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    provider = createFakeOrgModelProvider(key)
    captured = createCapturingLogger()
    capture = mock<typeof captureInferenceError>(() => {})
    await db.insert(inferencePrices).values(
      (['custom', 'anthropic'] as const).map((priceProvider) => ({
        provider: priceProvider,
        model: 'upstream-model',
        inputNanoUsdPerToken: 1n,
        outputNanoUsdPerToken: 2n,
      })),
    )
    await insertTestUsers(db, { id: member.id, name: 'Member', email: 'member@example.com' })
    const now = new Date()
    await db.insert(sessionTable).values({
      id: 'member-session',
      token: memberToken,
      userId: member.id,
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      createdAt: now,
      updatedAt: now,
    })
    app = new Elysia().use(
      createInferenceRoutes({
        auth: createAuth(db),
        database: db,
        fetchFn: provider.fetchFn,
        dnsLookup,
        logger: captured.logger,
        captureInferenceErrorFn: capture,
      }),
    )
  })

  afterEach(async () => {
    await cleanup()
  })

  const createModel = async (connectionProvider: 'custom' | 'anthropic' = 'custom') => {
    const connection = await createOrgProviderConnection(
      db,
      connectionProvider === 'custom'
        ? { provider: 'custom', name: 'Models', url: storedUrl, apiKey: key, actorId: member.id }
        : { provider: 'anthropic', name: 'Anthropic', apiKey: key, actorId: member.id },
      { dnsLookup },
    )
    const [model] = await createOrgModels(db, {
      providerConnectionId: connection.id,
      models: [{ model: 'upstream-model', name: 'Org model' }],
      actorId: member.id,
    })
    return { connection, model }
  }

  // The row id rides the header; the body names the same id, which matches no upstream id.
  const chat = (rowId: string, init: { signal?: AbortSignal; headers?: Record<string, string> } = {}) =>
    app.handle(
      new Request('http://localhost/chat/completions', {
        method: 'POST',
        headers: {
          ...(init.headers ?? authHeaders(signTestToken(memberToken))),
          'content-type': 'application/json',
          [inferenceModelIdHeader]: rowId,
        },
        body: JSON.stringify({ model: rowId, stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
        signal: init.signal,
      }),
    )

  const messages = (rowId: string) =>
    app.handle(
      new Request('http://localhost/chat/v1/messages', {
        method: 'POST',
        headers: {
          ...authHeaders(signTestToken(memberToken)),
          'content-type': 'application/json',
          [inferenceModelIdHeader]: rowId,
        },
        body: JSON.stringify({
          model: rowId,
          stream: true,
          max_tokens: 64,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      }),
    )

  it('refuses a model whose upstream id has no price, before it reaches the provider', async () => {
    const { connection } = await createModel()
    const [unpriced] = await createOrgModels(db, {
      providerConnectionId: connection.id,
      models: [{ model: 'unpriced-model', name: 'Unpriced' }],
      actorId: member.id,
    })
    const response = await chat(unpriced.id)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: { code: 'INFERENCE_PRICE_UNAVAILABLE' } })
    expect(provider.calls).toHaveLength(0)
  })

  it('streams a completion from the stored URL with the stored model id and the org key', async () => {
    const { model } = await createModel()
    const response = await chat(model.id)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Hello')
    const [call] = provider.calls
    expect(call).toMatchObject({ host: 'models.test', path: '/v1/chat/completions', redirect: 'manual' })
    expect(call.body.model).toBe('upstream-model')
    expect(call.headers.get('authorization')).toBe(`Bearer ${key}`)
  })

  it('streams the provider’s own model name back on both wires', async () => {
    const openai = await createModel()
    const anthropic = await createModel('anthropic')
    const completions = await (await chat(openai.model.id)).text()
    const messagesReply = await (await messages(anthropic.model.id)).text()
    expect(completions).toContain(`"model":"${fakeUpstreamModelName}"`)
    expect(messagesReply).toContain(`"model":"${fakeUpstreamModelName}"`)
  })

  it.each(['openai', 'anthropic'] as const)(
    'ends a malformed %s stream body-free, with nothing of the provider’s anywhere',
    async (wire) => {
      const { model } = await createModel(wire === 'openai' ? 'custom' : 'anthropic')
      const consoleCalls: unknown[][] = []
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        spyOn(console, method).mockImplementation((...args: unknown[]) => {
          consoleCalls.push(args)
        }),
      )
      try {
        provider.state.mode = { kind: 'malformed' }
        const send = wire === 'openai' ? chat : messages
        const reply = await (await send(model.id)).text().catch((error: Error) => error.name)
        expect(reply).toBe('OrgModelStreamError')
        expect(JSON.stringify([captured.lines, consoleCalls, capture.mock.calls])).not.toContain(key)
      } finally {
        for (const spy of spies) {
          spy.mockRestore()
        }
      }
    },
  )

  it('never forwards temperature upstream, on either route', async () => {
    const openai = await createModel()
    const anthropic = await createModel('anthropic')
    await app.handle(
      new Request('http://localhost/chat/completions', {
        method: 'POST',
        headers: {
          ...authHeaders(signTestToken(memberToken)),
          'content-type': 'application/json',
          [inferenceModelIdHeader]: openai.model.id,
        },
        body: JSON.stringify({
          model: openai.model.id,
          stream: true,
          temperature: 0.2,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      }),
    )
    await app.handle(
      new Request('http://localhost/chat/v1/messages', {
        method: 'POST',
        headers: {
          ...authHeaders(signTestToken(memberToken)),
          'content-type': 'application/json',
          [inferenceModelIdHeader]: anthropic.model.id,
        },
        body: JSON.stringify({
          model: anthropic.model.id,
          stream: true,
          max_tokens: 64,
          temperature: 0.2,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      }),
    )
    expect(provider.calls).toHaveLength(2)
    expect(provider.calls.map((call) => 'temperature' in call.body)).toEqual([false, false])
  })

  it('streams an Anthropic reply on the messages route', async () => {
    const { model } = await createModel('anthropic')
    const response = await messages(model.id)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Hello')
    const [call] = provider.calls
    expect(call).toMatchObject({ host: 'api.anthropic.com', path: '/v1/messages' })
    expect(call.body.model).toBe('upstream-model')
    expect(call.headers.get('x-api-key')).toBe(key)
    expect(call.headers.get('authorization')).toBeNull()
  })

  it('refuses a model on the other wire with ORG_MODEL_WRONG_API', async () => {
    const openai = await createModel()
    const anthropic = await createModel('anthropic')
    for (const response of [await messages(openai.model.id), await chat(anthropic.model.id)]) {
      expect(response.status).toBe(502)
      expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_WRONG_API' } })
    }
    expect(provider.calls).toEqual([])
  })

  it("refuses a blocked member's session before the route", async () => {
    const { model } = await createModel()
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, member.id))
    expect((await chat(model.id)).status).toBe(401)
    expect(provider.calls).toEqual([])
  })

  it('answers an anonymous caller with ORG_MODEL_UNAVAILABLE', async () => {
    const { model } = await createModel()
    const now = new Date()
    await db.insert(user).values({ id: 'anon-1', name: 'Anonymous', email: 'anon-1@anonymous.test', isAnonymous: true })
    await db.insert(sessionTable).values({
      id: 'anon-session',
      token: 'anon-token',
      userId: 'anon-1',
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      createdAt: now,
      updatedAt: now,
    })
    const response = await chat(model.id, { headers: authHeaders(signTestToken('anon-token')) })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
    expect(provider.calls).toEqual([])
  })

  it('refuses a model or connection that is off or removed, and treats another org’s or an unknown one as no model', async () => {
    const modelOff = await createModel()
    await updateOrgModel(db, { id: modelOff.model.id, patch: { enabled: false }, actorId: member.id })
    const connectionOff = await createModel()
    await updateOrgProviderConnection(
      db,
      { id: connectionOff.connection.id, enabled: false, actorId: member.id },
      { dnsLookup },
    )
    const modelRemoved = await createModel()
    await deleteOrgModel(db, { id: modelRemoved.model.id, actorId: member.id })
    const connectionRemoved = await createModel()
    await deleteOrgProviderConnection(db, { id: connectionRemoved.connection.id, actorId: member.id })
    await db.insert(organization).values({ id: 'other-org', name: 'Other', slug: 'other-org' })
    await db.insert(orgProviderConnection).values({
      id: 'other-connection',
      orgId: 'other-org',
      provider: 'custom',
      name: 'Other',
      url: storedUrl,
    })
    await db.insert(orgModel).values({
      id: 'other-model',
      orgId: 'other-org',
      providerConnectionId: 'other-connection',
      name: 'Other',
      model: 'other-upstream',
    })
    const ids = [modelOff.model.id, connectionOff.model.id, modelRemoved.model.id, connectionRemoved.model.id]
    for (const id of ids) {
      const response = await chat(id)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
    }
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const id of ['other-model', 'no-such-model']) {
        expect((await chat(id)).status).toBe(500)
      }
    } finally {
      errorSpy.mockRestore()
    }
    expect(provider.calls).toEqual([])
  })

  it('refuses a catalog switch row as if it did not exist', async () => {
    const { connection } = await createModel()
    await db.insert(orgModel).values({
      id: 'catalog-switch',
      orgId: getCurrentOrganizationId(),
      providerConnectionId: connection.id,
      origin: 'deployment',
      catalogModel: 'gpt-oss',
    })
    const response = await chat('catalog-switch')
    expect(response.status).toBe(404)
    expect(provider.calls).toEqual([])
  })

  it('maps provider failures to fixed codes, never passing a status or body through', async () => {
    const { model } = await createModel()
    const cases: [FakeOrgModelMode, number, string][] = [
      [{ kind: 'status', status: 426 }, 422, 'ORG_MODEL_UPSTREAM_REJECTED'],
      [{ kind: 'status', status: 401 }, 502, 'ORG_MODEL_UPSTREAM_AUTH'],
      [{ kind: 'status', status: 403 }, 502, 'ORG_MODEL_UPSTREAM_AUTH'],
      [{ kind: 'status', status: 404 }, 502, 'ORG_MODEL_UPSTREAM_NOT_FOUND'],
      [{ kind: 'status', status: 400 }, 422, 'ORG_MODEL_UPSTREAM_REJECTED'],
      [{ kind: 'status', status: 400, message: 'maximum context length exceeded' }, 422, 'ORG_MODEL_CONTEXT_LENGTH'],
      [{ kind: 'status', status: 429 }, 429, 'ORG_MODEL_RATE_LIMITED'],
      [{ kind: 'status', status: 503 }, 502, 'ORG_MODEL_UPSTREAM_ERROR'],
      [{ kind: 'redirect' }, 502, 'ORG_MODEL_UPSTREAM_BLOCKED'],
    ]
    for (const [mode, status, code] of cases) {
      provider.state.mode = mode
      const response = await chat(model.id)
      const text = await response.text()
      expect({ status: response.status, body: JSON.parse(text) }).toEqual({ status, body: { error: { code } } })
      expect(text).not.toContain(key)
    }
    // The redirect's target got nothing.
    expect(provider.calls.every((call) => call.host === 'models.test')).toBe(true)
  })

  it('reports a blocked internal address (cloud metadata) as blocked', async () => {
    const { model, connection } = await createModel()
    const privateApp = new Elysia().use(
      createInferenceRoutes({
        auth: createAuth(db),
        database: db,
        fetchFn: provider.fetchFn,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        captureInferenceErrorFn: capture,
      }),
    )
    const response = await privateApp.handle(
      new Request('http://localhost/chat/completions', {
        method: 'POST',
        headers: {
          ...authHeaders(signTestToken(memberToken)),
          'content-type': 'application/json',
          [inferenceModelIdHeader]: model.id,
        },
        body: JSON.stringify({ model: model.id, stream: true, messages: [] }),
      }),
    )
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_UPSTREAM_BLOCKED' } })
    expect(provider.calls).toEqual([])
    expect(connection.url).toBe(storedUrl)
  })

  it('refuses a key bound to another URL with a body-free log line', async () => {
    const { model, connection } = await createModel()
    const [row] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.id, connection.id))
    await db
      .update(orgSecret)
      .set({ boundUrl: 'https://elsewhere.test/v1' })
      .where(eq(orgSecret.id, row.secretId ?? ''))
    const response = await chat(model.id)
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_UPSTREAM_AUTH' } })
    expect(provider.calls).toEqual([])
    expect(captured.lines.filter((line) => line.event === 'org_model_key_unusable')).toEqual([
      expect.objectContaining({ event: 'org_model_key_unusable', provider: 'org' }),
    ])
    const logged = JSON.stringify(captured.lines)
    for (const leaked of [key, storedUrl, 'elsewhere.test', model.id]) {
      expect(logged).not.toContain(leaked)
    }
  })

  it('keeps the key out of the reply, the logs and telemetry when the provider echoes it', async () => {
    const { model } = await createModel()
    provider.state.mode = { kind: 'status', status: 401 }
    const refused = await (await chat(model.id)).text()
    provider.state.mode = { kind: 'stream-error' }
    const streamed = await (await chat(model.id)).text().catch((error: Error) => `${error.name}: ${error.message}`)
    expect(streamed).toBe('OrgModelStreamError: The org model stream failed')
    for (const text of [refused, streamed]) {
      expect(text).not.toContain(key)
    }
    expect(capture).toHaveBeenCalled()
    const reported = JSON.stringify([capture.mock.calls, captured.lines])
    for (const leaked of [key, storedUrl, 'models.test', 'upstream-model']) {
      expect(reported).not.toContain(leaked)
    }
    for (const [event] of capture.mock.calls) {
      expect(event).toMatchObject({ provider: 'custom' })
    }
  })

  it('ends the provider call when the member leaves mid-stream, and reports nothing', async () => {
    const { model } = await createModel()
    provider.state.mode = { kind: 'hang' }
    const controller = new AbortController()
    const response = await chat(model.id, { signal: controller.signal })
    const reader = response.body?.getReader()
    await reader?.read()
    expect(await db.select().from(inferenceUsage)).toMatchObject([{ settled: false }])
    controller.abort()
    const upstreamSignal = provider.calls[0].signal
    const deadline = Date.now() + 1000
    while (!upstreamSignal?.aborted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(upstreamSignal?.aborted).toBe(true)
    // The member's stream ends once the relay is done with the cut upstream, so nothing can report after it.
    const drain = async (): Promise<void> => {
      const next = await reader?.read().catch(() => ({ done: true }))
      return next?.done ? undefined : drain()
    }
    await drain()
    expect(capture).not.toHaveBeenCalled()
    // The admin's provider bills what streamed, so the member is charged an estimate of it: not the whole hold
    // and not nothing.
    const [usage] = await db.select().from(inferenceUsage)
    expect(usage).toMatchObject({ settled: true, completionTokens: 1 })
    expect(usage.costNanoUsd).toBeGreaterThan(0)
  })

  it('reports nothing for a member who stopped before the provider answered', async () => {
    const { model } = await createModel()
    provider.state.mode = { kind: 'stall' }
    const controller = new AbortController()
    const pending = chat(model.id, { signal: controller.signal })
    const started = Date.now() + 10_000
    while (provider.calls.length === 0 && Date.now() < started) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(provider.calls).toHaveLength(1)
    expect(await db.select().from(inferenceUsage)).toMatchObject([{ settled: false }])
    controller.abort()
    // The member's own request may end aborted; when it answers, it says the provider didn't.
    const response = await pending.catch(() => null)
    const outcome = response === null ? 'aborted' : ((await response.json()) as { error: { code: string } }).error.code
    expect(['aborted', 'ORG_MODEL_UPSTREAM_UNREACHABLE']).toContain(outcome)
    expect(capture).not.toHaveBeenCalled()
    const deadline = Date.now() + 10_000
    while ((await db.select().from(inferenceUsage)).length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(await db.select().from(inferenceUsage)).toEqual([])
  })
})
