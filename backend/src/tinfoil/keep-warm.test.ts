/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgProviderConnection, orgSecret } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createTinfoilKeepWarm, type TinfoilKeepWarmLogger } from './keep-warm'
import { createTinfoilUpstreamOriginStore } from './upstream-origin'

const tinfoilKey = 'test-tinfoil-key'

/** Wait until `condition` holds: each tick reads the connection before it fetches. */
const waitFor = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
    await Bun.sleep(1)
  }
  expect(condition()).toBe(true)
}

const createLogger = () => {
  const entries: Array<{ level: 'debug' | 'warn'; context: Record<string, unknown>; message: string }> = []
  const logger: TinfoilKeepWarmLogger = {
    debug: (context, message) => entries.push({ level: 'debug', context, message }),
    warn: (context, message) => entries.push({ level: 'warn', context, message }),
  }

  return { entries, logger }
}

describe('createTinfoilKeepWarm', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db: database, cleanup } = await createTestDb())
    await seedDeploymentConnection(database, { provider: 'tinfoil', key: tinfoilKey })
  })

  afterEach(async () => {
    await cleanup()
  })

  it('probes the configured default before traffic, repeats, and stops cleanly', async () => {
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ input, init })
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, {
      fetchFn,
      intervalMs: 5,
      logger,
      upstreamOriginStore: createTinfoilUpstreamOriginStore(),
    })

    await keepWarm.start()
    try {
      // One probe before the first interval fires, then the timer repeats it.
      await waitFor(() => requests.length === 1)
      await waitFor(() => requests.length > 1)
    } finally {
      keepWarm.stop()
    }

    const requestCountAfterStop = requests.length
    await new Promise((resolve) => setTimeout(resolve, 15))

    expect(requests).toHaveLength(requestCountAfterStop)
    const firstRequest = requests[0]
    expect(firstRequest?.input.toString()).toBe('https://inference.tinfoil.sh/v1/models')
    expect(firstRequest?.init?.method).toBe('GET')
    expect(new Headers(firstRequest?.init?.headers).get('authorization')).toBe(`Bearer ${tinfoilKey}`)
  })

  it('probes the latest upstream origin while preserving the configured API prefix', async () => {
    const requests: Array<RequestInfo | URL> = []
    const fetchFn = (async (input: RequestInfo | URL) => {
      requests.push(input)
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const upstreamOriginStore = createTinfoilUpstreamOriginStore()
    upstreamOriginStore.record(
      'https://router.inf6.tinfoil.sh/v1/chat/completions?stream=true',
      'https://inference.tinfoil.sh/v1',
    )
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, {
      fetchFn,
      intervalMs: 100,
      logger,
      upstreamOriginStore,
    })

    await keepWarm.start()
    await waitFor(() => requests.length === 1)
    keepWarm.stop()

    expect(upstreamOriginStore.get('https://inference.tinfoil.sh/v1')).toBe('https://router.inf6.tinfoil.sh')
    expect(requests[0]?.toString()).toBe('https://router.inf6.tinfoil.sh/v1/models')
  })

  it('ignores an origin recorded for another connection URL, so a new key goes to its own URL', async () => {
    const requests: Array<RequestInfo | URL> = []
    const fetchFn = (async (input: RequestInfo | URL) => {
      requests.push(input)
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const upstreamOriginStore = createTinfoilUpstreamOriginStore()
    upstreamOriginStore.record('https://router.inf6.tinfoil.sh/v1/models', 'https://old-enclave.example/v1')
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, { fetchFn, intervalMs: 100, logger, upstreamOriginStore })

    await keepWarm.start()
    await waitFor(() => requests.length === 1)
    keepWarm.stop()

    expect(requests[0]?.toString()).toBe('https://inference.tinfoil.sh/v1/models')
  })

  it('does not start without a Tinfoil connection at boot', async () => {
    await database.delete(orgProviderConnection)
    const requests: Array<RequestInfo | URL> = []
    const fetchFn = (async (input: RequestInfo | URL) => {
      requests.push(input)
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, { fetchFn, intervalMs: 1, logger })

    await keepWarm.start()
    // A connection that appears now would get ticks from a running timer, so none means the timer never started.
    await seedDeploymentConnection(database, { provider: 'tinfoil', key: tinfoilKey })
    await Bun.sleep(10)
    keepWarm.stop()

    expect(requests).toHaveLength(0)
  })

  it('does not start, and does not throw, when the boot read fails', async () => {
    const { entries, logger } = createLogger()
    const failing = {
      select: () => {
        throw new Error('database down')
      },
    } as unknown as typeof database
    const keepWarm = createTinfoilKeepWarm(failing, {
      fetchFn: (async () => new Response('{}')) as unknown as typeof fetch,
      logger,
    })
    await keepWarm.start()
    keepWarm.stop()
    expect(entries).toEqual([
      {
        level: 'warn',
        context: { errorName: 'Error' },
        message: 'Tinfoil enclave keep-warm could not read its connection, so it stays off',
      },
    ])
  })

  it('skips a tick while the connection is off, and sends the key stored at the time of each tick', async () => {
    const keys: (string | null)[] = []
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get('authorization'))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    await database.update(orgProviderConnection).set({ enabled: false })
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, { fetchFn, intervalMs: 2, logger })

    await keepWarm.start()
    try {
      await Bun.sleep(15)
      expect(keys).toEqual([])
      await database.update(orgSecret).set({ value: 'rotated-tinfoil-key' })
      await database.update(orgProviderConnection).set({ enabled: true })
      await waitFor(() => keys.length > 0)
      expect(keys[0]).toBe('Bearer rotated-tinfoil-key')
    } finally {
      keepWarm.stop()
    }
  })

  it('warms after the connection is removed and added back, and from a start that finds it removed', async () => {
    const keys: (string | null)[] = []
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get('authorization'))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    await database.update(orgProviderConnection).set({ deletedAt: new Date(), secretId: null })
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, { fetchFn, intervalMs: 2, logger })

    await keepWarm.start()
    try {
      await Bun.sleep(15)
      expect(keys).toEqual([])
      const [row] = await database.select().from(orgProviderConnection)
      await database.insert(orgSecret).values({
        id: 'restored-secret',
        orgId: row.orgId,
        value: 'restored-tinfoil-key',
        last4: '-key',
        boundUrl: row.url,
      })
      await database
        .update(orgProviderConnection)
        .set({ deletedAt: null, secretId: 'restored-secret' })
        .where(eq(orgProviderConnection.id, row.id))
      await waitFor(() => keys.length > 0)
      expect(keys[0]).toBe('Bearer restored-tinfoil-key')
    } finally {
      keepWarm.stop()
    }
  })

  it('resumes probing after start, stop, and start', async () => {
    const requests: Array<RequestInfo | URL> = []
    const fetchFn = (async (input: RequestInfo | URL) => {
      requests.push(input)
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const { logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, {
      fetchFn,
      intervalMs: 100,
      logger,
    })

    await keepWarm.start()
    await waitFor(() => requests.length === 1)
    keepWarm.stop()
    await keepWarm.start()

    try {
      await waitFor(() => requests.length === 2)
    } finally {
      keepWarm.stop()
    }
  })

  it('times out failed probes, logs only safe metadata, and ignores the failure', async () => {
    const aborted = Promise.withResolvers<unknown>()
    const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal

      return new Promise<Response>((_resolve, reject) => {
        const rejectOnAbort = () => {
          aborted.resolve(signal.reason)
          reject(signal.reason)
        }
        signal.addEventListener('abort', rejectOnAbort, { once: true })
        if (signal.aborted) {
          rejectOnAbort()
        }
      })
    }) as unknown as typeof fetch
    const { entries, logger } = createLogger()
    const keepWarm = createTinfoilKeepWarm(database, {
      fetchFn,
      intervalMs: 100,
      timeoutMs: 1,
      logger,
    })

    await keepWarm.start()
    try {
      expect(await aborted.promise).toBeInstanceOf(DOMException)
      await new Promise((resolve) => setImmediate(resolve))
    } finally {
      keepWarm.stop()
    }

    expect(entries).toHaveLength(1)
    expect(entries[0]).toEqual({
      level: 'debug',
      context: { errorName: 'TimeoutError' },
      message: 'Tinfoil enclave keep-warm request failed',
    })
    expect(JSON.stringify(entries)).not.toContain(tinfoilKey)
  })
})
