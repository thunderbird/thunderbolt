/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { auditEvent, orgAgent } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { createTestDb } from '@/test-utils/db'
import { type FakeAcpAgent, fakeAcpInitializeResult, startFakeAcpAgent } from '@/test-utils/fake-acp-agent'
import { createPostgresTestDb, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import { APIError } from 'better-auth'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { reprobeAdminAgent, updateAdminAgent } from './agents'

/*
 * Saves that race another save of the same agent. PGlite runs one transaction at a time, so the
 * other save is simulated: `racing` commits a change right before the save's own transaction opens,
 * after the save has read the row and probed. Real lock contention runs on `TEST_POSTGRES_URL`.
 */

const orgId = getCurrentOrganizationId()
const actorId = 'admin-1'

/** `database`, whose next transaction first commits `change`, as a save that landed meanwhile would. */
const racing = (database: typeof DbType, change: () => Promise<unknown>) =>
  new Proxy(database, {
    get: (target, key, receiver) =>
      key === 'transaction'
        ? async (...args: unknown[]) => {
            await change()
            return (target.transaction as (...forwarded: unknown[]) => Promise<unknown>)(...args)
          }
        : Reflect.get(target, key, receiver),
  })

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(APIError)
    return ((error as APIError).body as { code: string }).code
  }
  throw new Error('expected the save to fail')
}

describe('admin agent saves racing another save', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  let agent: FakeAcpAgent
  let spies: ConsoleSpies

  beforeAll(() => {
    spies = setupConsoleSpy()
  })

  afterAll(() => {
    spies.restore()
  })

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    agent = startFakeAcpAgent()
    // Each path reports its own modes, so the snapshot shows which URL it came from.
    agent.state.respond = (request, path) =>
      request.method === 'initialize'
        ? { result: fakeAcpInitializeResult(path) }
        : { result: { sessionId: 's', modes: { currentModeId: path, availableModes: [{ id: path, name: path }] } } }
    await db.insert(orgAgent).values({ id: 'agent', orgId, name: 'Agent', url: `${agent.url}/one` })
  })

  afterEach(async () => {
    await agent.stop()
    await cleanup()
  })

  const row = async () => (await db.select().from(orgAgent).where(eq(orgAgent.id, 'agent')))[0]
  const moveTo = (path: string) => () => db.update(orgAgent).set({ url: `${agent.url}${path}` })

  it('refuses to store a check of a URL that another save changed while it probed', async () => {
    expect(await codeOf(reprobeAdminAgent(racing(db, moveTo('/two')), 'agent', actorId))).toBe('ORG_AGENT_CHANGED')
    expect(await row()).toMatchObject({ url: `${agent.url}/two`, capabilities: null, capabilitiesProbedAt: null })
  })

  it('refuses a URL that became new after the read, since it was never probed', async () => {
    const save = updateAdminAgent(racing(db, moveTo('/two')), 'agent', { url: `${agent.url}/one` }, actorId)
    expect(await codeOf(save)).toBe('ORG_AGENT_CHANGED')
    expect((await row()).url).toBe(`${agent.url}/two`)
  })

  it('stores a new URL with its own snapshot when another URL landed while it probed', async () => {
    await updateAdminAgent(racing(db, moveTo('/three')), 'agent', { url: `${agent.url}/two` }, actorId)
    expect(await row()).toMatchObject({
      url: `${agent.url}/two`,
      capabilities: { modes: [{ id: '/two', name: '/two' }] },
    })
  })
})

describe.skipIf(!postgresTestUrl)('admin agent saves on real Postgres', () => {
  let pg: Awaited<ReturnType<typeof createPostgresTestDb>>

  beforeAll(async () => {
    pg = await createPostgresTestDb()
  })

  afterAll(async () => {
    await pg.close()
  })

  it('waits for the row lock, so a save sees what an earlier one wrote', async () => {
    await pg.db.insert(orgAgent).values({ id: 'locked', orgId, name: 'First', url: 'wss://agent.example.test' })
    const release = Promise.withResolvers<void>()
    const earlier = pg.db.transaction(async (tx) => {
      await tx.select().from(orgAgent).where(eq(orgAgent.id, 'locked')).for('update')
      await release.promise
      await tx.update(orgAgent).set({ name: 'Second' }).where(eq(orgAgent.id, 'locked'))
    })
    const save = updateAdminAgent(pg.db, 'locked', { name: 'Third' }, actorId)
    await waitForLockWaiters(pg.db, 1)
    release.resolve()
    await earlier
    await save

    const [event] = await pg.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_agent.updated'))
    expect(event.changes).toEqual({ name: { from: 'Second', to: 'Third' } })
  })
})
