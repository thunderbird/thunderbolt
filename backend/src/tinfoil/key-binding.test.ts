/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { mockAuth } from '@/test-utils/mock-auth'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { createTinfoilRoutes } from './routes'
import { createTinfoilUpstreamOriginStore } from './upstream-origin'

let db: Awaited<ReturnType<typeof createTestDb>>['db']
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ db, cleanup } = await createTestDb())
})

afterEach(async () => {
  await cleanup()
})

/** The origins a member's `GET /models` reaches with the stored key, given the enclave header. */
const keyedOrigins = async (storedUrl: string, key: string, enclaveHeader: string) => {
  await seedDeploymentConnection(db, { provider: 'tinfoil', url: storedUrl, key })
  const origins: string[] = []
  const fetchFn = (async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get('authorization') === `Bearer ${key}`) {
      origins.push(new URL(url).origin)
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const app = new Elysia().use(
    createTinfoilRoutes({
      auth: mockAuth,
      database: db,
      fetchFn,
      upstreamOriginStore: createTinfoilUpstreamOriginStore(),
      captureInferenceErrorFn: () => {},
    }),
  )
  const res = await app.handle(
    new Request('http://localhost/tinfoil/v1/models', { headers: { 'X-Tinfoil-Enclave-Url': enclaveHeader } }),
  )
  await res.arrayBuffer()
  return origins
}

it('never sends a key bound to a non-tinfoil.sh URL to the host a member picks', async () => {
  const origins = await keyedOrigins(
    'https://enclave.corp.example/v1',
    'tf-key-bound-to-private-enclave-0001',
    'https://member-picked.tinfoil.sh',
  )

  expect(origins).toEqual(['https://enclave.corp.example'])
})

it('still honours the enclave header while the stored URL is a tinfoil.sh host', async () => {
  const origins = await keyedOrigins(
    'https://inference.tinfoil.sh/v1',
    'tf-key-bound-to-tinfoil-host-0001',
    'https://router.inf6.tinfoil.sh',
  )

  expect(origins).toEqual(['https://router.inf6.tinfoil.sh'])
})
