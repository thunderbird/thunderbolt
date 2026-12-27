/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSearchRoutes } from '@/api/search'
import { clearSettingsCache } from '@/config/settings'
import { orgProviderConnection } from '@/db/schema'
import { createDeploymentConnectionReader } from '@/org/deployment-connections'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { mockAuth } from '@/test-utils/mock-auth'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Exa } from 'exa-js'
import { getExaClient } from './exa'
import { createProToolsRoutes } from './routes'

/*
 * exa-js binds `fetch` when it loads, which is the test setup's guard: every call it makes throws an error naming
 * the URL it dialled. That guard is the transport here, so these cases read the URL off its error.
 */

describe('Exa on the stored connection', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  const savedKey = process.env.EXA_API_KEY

  beforeAll(() => {
    // Set, so a client that fell back to the env would find it.
    process.env.EXA_API_KEY = 'env-key-must-not-be-sent'
    clearSettingsCache()
  })

  afterAll(() => {
    if (savedKey === undefined) {
      delete process.env.EXA_API_KEY
    } else {
      process.env.EXA_API_KEY = savedKey
    }
    clearSettingsCache()
  })

  beforeEach(async () => {
    ;({ db: database, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  it('dials the stored root with one slash before the path, with the stored key', async () => {
    await seedDeploymentConnection(database, { provider: 'exa', key: 'exa-stored-key-0123' })
    const client = await getExaClient(createDeploymentConnectionReader(database))
    await expect(client!.search('thunderbolt', { numResults: 1 })).rejects.toThrow('fetch("https://api.exa.ai/search")')
    // exa-js keeps the key in a private field and offers no other way to read it before the call.
    expect((client as unknown as { headers: Headers }).headers.get('x-api-key')).toBe('exa-stored-key-0123')
  })

  it('serves fetch-content on the stored key, through the default reader', async () => {
    await seedDeploymentConnection(database, { provider: 'exa', key: 'exa-stored-key-0123' })
    // exa-js binds `fetch` when it loads, so its one request method is where the key it sends is read.
    const sent: (string | null)[] = []
    const request = spyOn(Exa.prototype as unknown as { request: () => Promise<unknown> }, 'request')
    request.mockImplementation(async function (this: { headers: Headers }) {
      sent.push(this.headers.get('x-api-key'))
      return { results: [{ id: 'r1', url: 'https://example.com', title: 'Example', text: 'Page text' }] }
    })
    try {
      const app = createProToolsRoutes(mockAuth, undefined, createDeploymentConnectionReader(database))
      const response = await app.handle(
        new Request('http://localhost/pro/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com' }),
        }),
      )
      expect(response.status).toBe(200)
      expect(sent).toEqual(['exa-stored-key-0123'])
    } finally {
      request.mockRestore()
    }
  })

  it('reads as no client when the connection has no key, so exa-js never falls back to EXA_API_KEY', async () => {
    await seedDeploymentConnection(database, { provider: 'exa' })
    expect(await getExaClient(createDeploymentConnectionReader(database))).toBeNull()
  })

  it('answers search and fetch-content as 503 once the connection is removed, through the default reader', async () => {
    await seedDeploymentConnection(database, { provider: 'exa', key: 'exa-stored-key-0123' })
    await database.update(orgProviderConnection).set({ deletedAt: new Date(), secretId: null })
    const reader = createDeploymentConnectionReader(database)
    const search = await createSearchRoutes(mockAuth, undefined, { deploymentConnections: reader }).handle(
      new Request('http://localhost/search?q=thunderbolt'),
    )
    expect(search.status).toBe(503)
    const fetchContent = await createProToolsRoutes(mockAuth, undefined, reader).handle(
      new Request('http://localhost/pro/fetch-content', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com' }),
      }),
    )
    expect(fetchContent.status).toBe(503)
  })

  it('answers search as not configured once the connection is off, through the default reader', async () => {
    await seedDeploymentConnection(database, { provider: 'exa', key: 'exa-stored-key-0123' })
    const app = createSearchRoutes(mockAuth, undefined, {
      deploymentConnections: createDeploymentConnectionReader(database),
    })
    const search = () => app.handle(new Request('http://localhost/search?q=thunderbolt'))

    // On: the request reaches the transport, which the guard refuses.
    expect((await search()).status).toBe(500)
    await database.update(orgProviderConnection).set({ enabled: false })
    const off = await search()
    expect(off.status).toBe(503)
    expect(await off.json()).toEqual({ error: 'Search service is not configured' })
  })
})
