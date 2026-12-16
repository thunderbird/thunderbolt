/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { seedOrgModels } from '@/org/seed-models'
import { grantHaystackAgent, seedDeploymentConnection, seedHaystackAgent } from '@/test-utils/deployment-connections'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Exa } from 'exa-js'
import { eq } from 'drizzle-orm'

/*
 * Two app instances on one database stand for two workers or replicas. A key an admin changes through
 * one reaches the provider on the other's next request, with no restart and no cache to expire: each
 * case serves a request through the other worker first, so a cache it filled would still send the old key.
 */

describe('a provider key changed on one worker', () => {
  let database: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let workerA: TestAppHandle
  let workerB: TestAppHandle
  const upstream: { url: string; authorization: string | null; apiKey: string | null }[] = []

  const fetchFn = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      upstream.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        apiKey: request.headers.get('x-api-key'),
      })
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'stub' } },
        { status: 400 },
      )
    },
    { preconnect: () => undefined },
  )

  beforeEach(async () => {
    ;({ db: database, cleanup } = await createTestDb())
    upstream.length = 0
    workerA = await createAdminTestApp({ database, fetchFn })
    workerB = await createAdminTestApp({ database, fetchFn })
    const [admin] = await database.select({ id: user.id }).from(user).where(eq(user.email, workerA.email))
    await grantTestAdmin(database, admin.id)
  })

  afterEach(async () => {
    await cleanup()
  })

  /** Rotate a connection's key through worker A's admin API. */
  const rotate = async (id: string, apiKey: string) => {
    const response = await workerA.app.handle(
      new Request(`http://localhost/v1/admin/org-connections/${id}`, {
        method: 'PATCH',
        headers: { ...authHeaders(workerA.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      }),
    )
    expect(response.status).toBe(200)
  }
  const throughB = (path: string, init: RequestInit = {}) =>
    workerB.app.handle(
      new Request(`http://localhost/v1${path}`, {
        ...init,
        headers: { ...authHeaders(workerB.bearerToken), 'content-type': 'application/json' },
      }),
    )

  const messagesRequest = {
    method: 'POST',
    body: JSON.stringify({
      model: 'opus-5-5',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Hi' }],
    }),
  }

  /**
   * Serve one request through B on the first key, rotate it through A, then serve one more through B. A cache
   * filled by B's first request would send the first key again.
   */
  const beforeAndAfterRotation = async (id: string, nextKey: string, sendThroughB: () => Promise<unknown>) => {
    await sendThroughB()
    const before = [...upstream]
    upstream.length = 0
    await rotate(id, nextKey)
    await sendThroughB()
    return { before, after: [...upstream] }
  }

  it('reaches Anthropic Messages through the other worker', async () => {
    const id = await seedDeploymentConnection(database, { provider: 'anthropic', key: 'sk-ant-before-rotation' })
    await seedOrgModels(database)
    const { before, after } = await beforeAndAfterRotation(id, 'sk-ant-after-rotation-01', () =>
      throughB('/chat/v1/messages', messagesRequest),
    )
    expect(before).toContainEqual(expect.objectContaining({ apiKey: 'sk-ant-before-rotation' }))
    expect(after.map(({ url, apiKey }) => ({ url, apiKey }))).toContainEqual({
      url: 'https://api.anthropic.com/v1/messages',
      apiKey: 'sk-ant-after-rotation-01',
    })
    expect(after.map(({ apiKey }) => apiKey)).not.toContain('sk-ant-before-rotation')
  })

  it('reaches the Tinfoil enclave through the other worker', async () => {
    const id = await seedDeploymentConnection(database, { provider: 'tinfoil', key: 'tinfoil-before-rotation' })
    const { before, after } = await beforeAndAfterRotation(id, 'tinfoil-after-rotation-01', () =>
      throughB('/tinfoil/models'),
    )
    expect(before).toContainEqual(expect.objectContaining({ authorization: 'Bearer tinfoil-before-rotation' }))
    expect(after).toEqual([
      expect.objectContaining({
        url: 'https://inference.tinfoil.sh/v1/models',
        authorization: 'Bearer tinfoil-after-rotation-01',
      }),
    ])
  })

  it('reaches the Haystack files route through the other worker', async () => {
    const id = await seedHaystackAgent(database, {
      key: 'haystack-before-rotation',
      url: 'https://haystack.test/api/v1/workspaces/docs',
    })
    await grantHaystackAgent(database, workerB.email)
    const { before, after } = await beforeAndAfterRotation(id, 'haystack-after-rotation-01', () =>
      throughB('/haystack/files/rag.file-1'),
    )
    expect(before).toContainEqual(expect.objectContaining({ authorization: 'Bearer haystack-before-rotation' }))
    expect(after).toEqual([
      expect.objectContaining({
        // The dial is pinned to the address the stub resolver gave.
        url: 'https://1.2.3.4/api/v1/workspaces/docs/files/file-1',
        authorization: 'Bearer haystack-after-rotation-01',
      }),
    ])
  })

  it("reaches Exa search through the other worker's own search wiring", async () => {
    // exa-js binds `fetch` when it loads, so its one request method is where the key it sends is read.
    const searched: (string | null)[] = []
    const request = spyOn(Exa.prototype as unknown as { request: () => Promise<unknown> }, 'request')
    request.mockImplementation(async function (this: { headers: Headers }) {
      searched.push(this.headers.get('x-api-key'))
      return { results: [] }
    })
    try {
      const id = await seedDeploymentConnection(database, { provider: 'exa', key: 'exa-before-rotation' })
      const search = async () => expect((await throughB('/search?q=thunderbolt')).status).toBe(200)
      await search()
      await rotate(id, 'exa-after-rotation-01')
      await search()
      expect(searched).toEqual(['exa-before-rotation', 'exa-after-rotation-01'])
    } finally {
      request.mockRestore()
    }
  })
})
