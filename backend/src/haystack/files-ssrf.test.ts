/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { createMockAuth } from '@/test-utils/mock-auth'
import { insertTestUsers } from '@/test-utils/identity'
import { realFetch } from '@/test-utils/real-fetch'
import { createTestDb } from '@/test-utils/db'
import { seedHaystackAgent, grantHaystackAgent } from '@/test-utils/deployment-connections'
import { createTestSettings } from '@/test-utils/settings'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { createHaystackRoutes } from './routes'

let db: Awaited<ReturnType<typeof createTestDb>>['db']
let cleanup: () => Promise<void>
const servers: ReturnType<typeof Bun.serve>[] = []

beforeEach(async () => {
  ;({ db, cleanup } = await createTestDb())
})

afterEach(async () => {
  servers.splice(0).forEach((server) => server.stop(true))
  await cleanup()
})

it('an admin-set Haystack URL cannot reach an internal address through a redirect', async () => {
  let internalHits = 0
  const internal = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      internalHits++
      return new Response('INTERNAL-METADATA-SECRET')
    },
  })
  // A public-looking host that answers every request with a redirect to the internal one.
  const attacker = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => Response.redirect(`http://127.0.0.1:${internal.port}/latest/meta-data/`, 302),
  })
  servers.push(internal, attacker)
  await seedHaystackAgent(db, { url: 'https://files.attacker.example/' })
  await insertTestUsers(db, { id: 'member-1', email: 'member@example.test', name: 'Member' })
  await grantHaystackAgent(db, 'member@example.test')
  const memberAuth = createMockAuth('member-1')
  Object.defineProperty(memberAuth, '$context', { value: createAuth(db).$context })

  const inits: (RequestInit | undefined)[] = []
  // Stands in for the network: the pinned address reaches the attacker's server.
  const fetchFn = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      inits.push(init)
      return realFetch(String(input).replace('https://93.184.216.34', `http://127.0.0.1:${attacker.port}`), init)
    },
    { preconnect: () => {} },
  ) as unknown as typeof fetch

  const app = new Elysia({ prefix: '/v1' }).use(
    createHaystackRoutes({
      settings: createTestSettings(),
      auth: memberAuth,
      database: db,
      deps: { fetchFn, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] },
    }),
  )
  const res = await app.handle(new Request('http://localhost/v1/haystack/files/rag.abc'))
  const body = await res.text()

  expect(inits[0]?.redirect).toBe('manual')
  expect(body).not.toContain('INTERNAL-METADATA-SECRET')
  expect(internalHits).toBe(0)
})
