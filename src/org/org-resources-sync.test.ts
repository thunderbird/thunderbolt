/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { orgPoliciesTable, orgSkillsTable } from '@/db/tables'
import { createClient } from '@/lib/http'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { clearOrgResources, fetchAndStoreOrgResources } from './org-resources-sync'

const reply: OrgResourcesResponse = {
  policies: { ...orgPolicyDefaults, personal_models_allowed: false },
  skills: [{ id: 'skill-1', name: 'summarize', label: 'Summarize', description: null, instruction: 'Summarize.' }],
}

const tables = [orgPoliciesTable, orgSkillsTable]

const rowCounts = async () => Promise.all(tables.map(async (table) => (await getDb().select().from(table)).length))

/** A client whose `org/resources` answers with `respond`. */
const clientAnswering = (respond: () => Promise<Response>) =>
  createClient({ prefixUrl: 'http://backend.test/v1', fetch: () => respond() })

const json =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status })

describe('fetchAndStoreOrgResources', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
  })

  const store = (respond: () => Promise<Response>, signal = new AbortController().signal) =>
    fetchAndStoreOrgResources(getDb(), clientAnswering(respond), signal)

  it('writes every table from the reply', async () => {
    expect(await store(json(reply))).toBe('stored')

    const db = getDb()
    expect(await db.select().from(orgPoliciesTable)).toEqual([
      { id: 'personal_models_allowed', value: 'false' },
      { id: 'personal_agents_allowed', value: 'true' },
      { id: 'builtin_agent_allowed', value: 'true' },
    ])
    expect(await db.select().from(orgSkillsTable)).toEqual(reply.skills)
  })

  it('stores the policies of an older backend reply that has no skills', async () => {
    const policies = { ...orgPolicyDefaults, personal_models_allowed: false }
    expect(await store(json({ policies }))).toBe('stored')
    const db = getDb()
    expect(await db.select().from(orgPoliciesTable)).toContainEqual({ id: 'personal_models_allowed', value: 'false' })
    expect(await db.select().from(orgSkillsTable)).toEqual([])
  })

  it('replaces the rows a previous reply wrote', async () => {
    await store(json(reply))
    const empty: OrgResourcesResponse = { policies: orgPolicyDefaults, skills: [] }
    expect(await store(json(empty))).toBe('stored')
    expect(await rowCounts()).toEqual([3, 0])
    expect(await getDb().select().from(orgPoliciesTable)).toEqual([
      { id: 'personal_models_allowed', value: 'true' },
      { id: 'personal_agents_allowed', value: 'true' },
      { id: 'builtin_agent_allowed', value: 'true' },
    ])
  })

  it('empties every table on a 401', async () => {
    await store(json(reply))
    expect(await store(json({ code: 'UNAUTHENTICATED' }, 401))).toBe('cleared')
    expect(await rowCounts()).toEqual([0, 0])
  })

  it('keeps the rows on a network error or a server error', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await store(json(reply))
      expect(await store(() => Promise.reject(new TypeError('Failed to fetch')))).toBe('kept')
      expect(await store(json({}, 503))).toBe('kept')
      expect(await rowCounts()).toEqual([3, 1])
    } finally {
      warn.mockRestore()
    }
  })

  it('rethrows what is not a failed request, and keeps the rows', async () => {
    await store(json(reply))
    const notJson = () => Promise.resolve(new Response('<html>', { status: 200 }))
    await expect(store(notJson)).rejects.toBeInstanceOf(SyntaxError)
    expect(await rowCounts()).toEqual([3, 1])
  })

  it('writes nothing when the refresh was aborted before its reply landed', async () => {
    const controller = new AbortController()
    const late = Promise.withResolvers<Response>()
    const storing = store(() => late.promise, controller.signal)
    controller.abort()
    late.resolve(new Response(JSON.stringify(reply), { status: 200 }))
    expect(await storing).toBe('aborted')
    expect(await rowCounts()).toEqual([0, 0])
  })
})

describe('clearOrgResources', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('empties every org table', async () => {
    await fetchAndStoreOrgResources(getDb(), clientAnswering(json(reply)), new AbortController().signal)
    await clearOrgResources(getDb())
    expect(await rowCounts()).toEqual([0, 0])
  })
})
