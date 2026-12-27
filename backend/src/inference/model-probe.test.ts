/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { RouterHTTPClient } from 'tinfoil'
import { and, eq, sql } from 'drizzle-orm'
import { inferencePrices, orgProviderConnection } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { createDeploymentConnectionReader, type DeploymentConnectionReader } from '@/org/deployment-connections'
import { connectionsFrom, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { defaultModels } from '@shared/defaults/models'
import type { ProbeTarget } from '@/org/builtin-models'
import { createConfidentialTransport, probeCatalogModels, type ModelProbeFailure } from './model-probe'

const confidentialModels = defaultModels
  .filter(({ provider, isConfidential }) => provider === 'tinfoil' && isConfidential === 1)
  .map(({ model }) => model)
const directModel = defaultModels.find(({ provider }) => provider === 'thunderbolt')!.model
const directWireModel = 'claude-opus-5-5'

/** The bundled lineup as the health check sees it with both deployment connections in place. */
const bundledTargets: ProbeTarget[] = defaultModels.map(({ provider, model }) => ({
  model,
  identity: provider === 'tinfoil' ? { provider, model } : { provider: 'anthropic', model: directWireModel },
}))

const keys = { anthropic: 'anthropic-test-key', tinfoil: 'tinfoil-test-key' }
/** Build an OpenAI-compatible response without network access. */
const completion = (content: string | null | { type: string; text?: string }[] = 'OK') =>
  Response.json({ choices: [{ message: { content } }] })
/** Adapt request-oriented fakes to Bun's fetch contract. */
const transport = (handler: (request: Request) => Promise<Response>): typeof fetch =>
  Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
    preconnect: globalThis.fetch.preconnect,
  })

/** Match the safe diagnostic fields while allowing real elapsed time. */
const failure = (
  model: string,
  reason: ModelProbeFailure['reason'],
  stage: ModelProbeFailure['stage'],
  upstreamStatus?: number,
) => ({
  model,
  reason,
  provider: model === directModel ? 'anthropic' : 'tinfoil',
  upstreamModel: model === directModel ? directWireModel : model,
  elapsedMs: expect.any(Number),
  stage,
  ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
})

describe('createConfidentialTransport', () => {
  it('seals bodies with a fresh cache secret and serves the API under /v1', async () => {
    const fetch = transport(async () => completion())
    const create = spyOn(RouterHTTPClient, 'create').mockResolvedValue({
      fetch,
      baseURL: 'https://attested.test/',
    } as unknown as RouterHTTPClient)
    try {
      expect(await createConfidentialTransport()).toEqual({ fetch, baseURL: 'https://attested.test/v1/' })
      expect(create).toHaveBeenCalledWith({
        transport: { kind: 'ehbp' },
        userCacheSecret: expect.stringMatching(/^[0-9a-f]{64}$/),
      })
    } finally {
      create.mockRestore()
    }
  })
})

describe('probeCatalogModels', () => {
  let env: Awaited<ReturnType<typeof createTestDb>>
  let deploymentConnections: DeploymentConnectionReader
  beforeEach(async () => {
    env = await createTestDb()
    await seedDeploymentConnection(env.db, { provider: 'anthropic', key: keys.anthropic })
    await seedDeploymentConnection(env.db, { provider: 'tinfoil', key: keys.tinfoil })
    deploymentConnections = createDeploymentConnectionReader(env.db)
  })
  afterEach(async () => {
    await env.cleanup()
  })

  it('checks every catalog model using the correct authenticated transport and tiny payload', async () => {
    const seen: string[] = []
    const fake = (key: string, models: string[]) =>
      transport(async (request) => {
        expect(new URL(request.url).host).toBe(key === keys.tinfoil ? 'attested.test' : 'api.anthropic.com')
        const body = await request.json()
        expect(models).toContain(body.model)
        expect(request.headers.get('authorization')).toBe(`Bearer ${key}`)
        expect(body).toMatchObject({
          max_tokens: 256,
          stream: false,
          messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        })
        expect(body.temperature).toBeUndefined()
        expect(body.thinking).toEqual(key === keys.tinfoil ? { type: 'disabled' } : undefined)
        seen.push(body.model)
        return completion()
      })
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn: fake(keys.anthropic, [directWireModel]),
        confidentialTransport: {
          fetch: fake(keys.tinfoil, confidentialModels),
          baseURL: 'https://attested.test/v1',
        },
      }),
    ).toEqual([])
    expect(seen.sort()).toEqual([directWireModel, ...confidentialModels].sort())
  })

  it.each(['https://anthropic.test', 'https://anthropic.test/'])(
    'uses the configured Anthropic API root %s',
    async (root) => {
      const urls: string[] = []
      expect(
        await probeCatalogModels({
          models: bundledTargets,
          database: env.db,
          deploymentConnections: connectionsFrom({
            anthropic: { url: root, key: keys.anthropic },
            tinfoil: { key: keys.tinfoil },
          }),
          fetchFn: transport(async (request) => {
            urls.push(request.url)
            return completion()
          }),
          confidentialTransport: { fetch: transport(async () => completion()), baseURL: 'https://attested.test/v1' },
        }),
      ).toEqual([])
      expect(urls).toEqual(['https://anthropic.test/v1/chat/completions'])
    },
  )

  it.each(['failure', 'timeout'] as const)('bounds shared confidential initialization (%s)', async (kind) => {
    const create = spyOn(RouterHTTPClient, 'create').mockImplementation(async () => {
      if (kind === 'failure') {
        throw new TypeError('secret attestation details')
      }
      return new Promise<never>(() => {})
    })
    const logger = { warn: mock(() => {}) }
    const seen: string[] = []
    const fetchFn = transport(async (request) => {
      seen.push((await request.json()).model)
      return completion()
    })
    try {
      expect(
        await probeCatalogModels({
          models: bundledTargets,
          database: env.db,
          deploymentConnections,
          fetchFn,
          logger,
          timeoutMs: 50,
        }),
      ).toEqual(
        confidentialModels.map((model) =>
          failure(model, kind === 'failure' ? 'upstream-error' : 'timeout', 'attestation'),
        ),
      )
      expect(create).toHaveBeenCalledTimes(1)
      expect(seen).toEqual([directWireModel])
      expect(logger.warn).toHaveBeenCalledTimes(confidentialModels.length)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret attestation details')
      if (kind === 'failure') {
        expect(logger.warn).toHaveBeenCalledWith(
          {
            event: 'deep_health_model_probe_failed',
            ...failure(confidentialModels[0], 'upstream-error', 'attestation'),
          },
          'Model health probe failed',
        )
      }
    } finally {
      create.mockRestore()
    }
  })

  it.each([404, 500])('sanitises HTTP %i and never retries', async (status) => {
    const logger = { warn: mock(() => {}) }
    const calls: string[] = []
    const fetchFn = transport(async (request) => {
      calls.push((await request.json()).model)
      return Response.json({ error: { message: 'secret upstream details' } }, { status })
    })
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        logger,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual(defaultModels.map(({ model }) => failure(model, 'upstream-error', 'completion', status)))
    expect(calls).toHaveLength(defaultModels.length)
    expect(logger.warn).toHaveBeenCalledTimes(defaultModels.length)
    for (const { model } of defaultModels) {
      expect(logger.warn).toHaveBeenCalledWith(
        { event: 'deep_health_model_probe_failed', ...failure(model, 'upstream-error', 'completion', status) },
        'Model health probe failed',
      )
    }
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret upstream details')
  })

  it('sanitises thrown network errors', async () => {
    const logger = { warn: mock(() => {}) }
    const fetchFn = transport(async () => {
      throw Object.assign(new Error('secret network details HTTP 429'), { name: 'secret error name', status: 429 })
    })
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        logger,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual(defaultModels.map(({ model }) => failure(model, 'upstream-error', 'completion')))
    expect(logger.warn).toHaveBeenCalledTimes(defaultModels.length)
    for (const { model } of defaultModels) {
      expect(logger.warn).toHaveBeenCalledWith(
        { event: 'deep_health_model_probe_failed', ...failure(model, 'upstream-error', 'completion') },
        'Model health probe failed',
      )
    }
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret')
  })

  it.each([
    { provider: 'anthropic', state: 'off' },
    { provider: 'anthropic', state: 'removed' },
    { provider: 'tinfoil', state: 'off' },
    { provider: 'tinfoil', state: 'removed' },
  ] as const)('skips models whose connection is $state ($provider)', async ({ provider, state }) => {
    await env.db
      .update(orgProviderConnection)
      .set(state === 'off' ? { enabled: false } : { deletedAt: new Date() })
      .where(eq(orgProviderConnection.provider, provider))
    const seen: string[] = []
    const logger = { warn: mock(() => {}) }
    const fetchFn = transport(async (request) => {
      seen.push((await request.json()).model)
      return completion()
    })
    const missing = provider === 'anthropic' ? [directModel] : confidentialModels
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        logger,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual(missing.map((model) => failure(model, 'not-configured', 'configuration')))
    expect(seen.sort()).toEqual((provider === 'anthropic' ? [...confidentialModels] : [directWireModel]).sort())
    expect(logger.warn).toHaveBeenCalledTimes(missing.length)
  })

  it('sends only the stored key, whatever the server env sets for the OpenAI SDK', async () => {
    const serverEnv = {
      OPENAI_ORG_ID: 'env-org-must-not-be-sent',
      OPENAI_PROJECT_ID: 'env-project-must-not-be-sent',
      OPENAI_ADMIN_KEY: 'env-admin-key-must-not-be-sent',
      OPENAI_CUSTOM_HEADERS: 'Authorization: Bearer env-custom-must-not-be-sent',
    }
    const saved = Object.fromEntries(Object.keys(serverEnv).map((name) => [name, process.env[name]]))
    Object.assign(process.env, serverEnv)
    const sent: Headers[] = []
    const fetchFn = transport(async (request) => {
      sent.push(request.headers)
      return completion()
    })
    try {
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      })
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name]
        } else {
          process.env[name] = value
        }
      }
    }
    expect(sent.length).toBe(defaultModels.length)
    for (const headers of sent) {
      expect(JSON.stringify([...headers])).not.toContain('must-not-be-sent')
    }
    expect(sent.map((headers) => headers.get('authorization')).sort()).toEqual(
      [`Bearer ${keys.anthropic}`, ...confidentialModels.map(() => `Bearer ${keys.tinfoil}`)].sort(),
    )
  })

  it.each(['', '  ', null])('rejects empty text %j', async (content) => {
    const fetchFn = transport(async () => completion(content))
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual(defaultModels.map(({ model }) => failure(model, 'no-text', 'completion', 200)))
  })

  it('joins text parts', async () => {
    const fetchFn = transport(async () =>
      completion([{ type: 'text', text: '' }, { type: 'image_url' }, { type: 'text', text: 'OK' }]),
    )
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual([])
  })

  it('rejects all-empty text parts', async () => {
    const fetchFn = transport(async () =>
      completion([
        { type: 'text', text: '' },
        { type: 'text', text: '' },
      ]),
    )
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual(defaultModels.map(({ model }) => failure(model, 'no-text', 'completion', 200)))
  })

  it('cancels timed-out upstream requests', async () => {
    const controllers: AbortController[] = []
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController()
      controllers.push(controller)
      return controller.signal
    })
    const started = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    const fetchFn = transport(async (request) => {
      signals.push(request.signal)
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
        if (signals.length === defaultModels.length) {
          started.resolve()
        }
      })
    })
    try {
      const result = probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      })
      await started.promise
      for (const controller of controllers) {
        controller.abort(new DOMException('deadline', 'TimeoutError'))
      }
      expect(await result).toEqual(defaultModels.map(({ model }) => failure(model, 'timeout', 'completion')))
      expect(signals).toHaveLength(defaultModels.length)
      expect(signals.every((signal) => signal.aborted)).toBe(true)
    } finally {
      timeout.mockRestore()
    }
  })

  it('skips Anthropic when its price row is missing', async () => {
    await env.db
      .delete(inferencePrices)
      .where(and(eq(inferencePrices.provider, 'anthropic'), eq(inferencePrices.model, directWireModel)))
    const seen: string[] = []
    const fetchFn = transport(async (request) => {
      seen.push((await request.json()).model)
      return completion()
    })
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual([failure(directModel, 'missing-price', 'price')])
    expect(seen.sort()).toEqual([...confidentialModels].sort())
  })

  it('skips upstream calls for missing price rows', async () => {
    const missingModel = confidentialModels[0]
    await env.db.delete(inferencePrices).where(eq(inferencePrices.model, missingModel))
    const seen: string[] = []
    const fetchFn = transport(async (request) => {
      seen.push((await request.json()).model)
      return completion()
    })
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      }),
    ).toEqual([failure(missingModel, 'missing-price', 'price')])
    expect(seen).not.toContain(missingModel)
    expect(seen).toHaveLength(defaultModels.length - 1)
  })

  it('bounds the wait even when attestation ignores cancellation', async () => {
    const fetchFn = transport(async () => new Promise<Response>(() => {}))
    expect(
      await probeCatalogModels({
        models: bundledTargets,
        database: env.db,
        deploymentConnections,
        fetchFn,
        confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
        timeoutMs: 5,
      }),
    ).toEqual(defaultModels.map(({ model }) => failure(model, 'timeout', 'completion')))
  })

  it.each(['failure', 'timeout'] as const)('reports price read %s without calling providers', async (kind) => {
    const fetchFn = mock(async () => completion())
    const select = new Proxy(env.db.select, {
      apply: () => {
        if (kind === 'failure') {
          throw new Error('secret database details')
        }
        return { from: () => ({ where: () => ({ limit: () => new Promise<never>(() => {}) }) }) }
      },
    })
    const results = await probeCatalogModels({
      models: bundledTargets,
      database: { select, insert: env.db.insert.bind(env.db) },
      deploymentConnections,
      fetchFn: Object.assign(fetchFn, { preconnect: globalThis.fetch.preconnect }),
      timeoutMs: 5,
    })
    expect(results).toEqual(
      defaultModels.map(({ model }) => failure(model, kind === 'failure' ? 'upstream-error' : 'timeout', 'price')),
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('measures total elapsed time with a monotonic clock', async () => {
    const now = spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(237.4)
    try {
      const results = await probeCatalogModels({
        database: env.db,
        deploymentConnections,
        models: bundledTargets.filter(({ model }) => model === directModel),
        fetchFn: transport(async () => completion('')),
      })
      expect(results).toEqual([{ ...failure(directModel, 'no-text', 'completion', 200), elapsedMs: 137 }])
    } finally {
      now.mockRestore()
    }
  })

  it('bounds concurrency', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const active = new Set<Request>()
    const fetchFn = transport(async (request) => {
      active.add(request)
      expect(active.size).toBe(1)
      started.resolve()
      await release.promise
      active.delete(request)
      return completion()
    })
    const result = probeCatalogModels({
      models: bundledTargets,
      database: env.db,
      deploymentConnections,
      fetchFn,
      confidentialTransport: { fetch: fetchFn, baseURL: 'https://attested.test/v1' },
      concurrency: 1,
    })
    await started.promise
    try {
      // Drain queued price reads while the first upstream request remains blocked.
      await env.db.execute(sql`select 1`)
      expect(active.size).toBe(1)
    } finally {
      release.resolve()
    }
    expect(await result).toEqual([])
  })
})
