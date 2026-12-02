/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { orgModelsTable } from '@/db/tables'
import type { MemberOrgModel } from '@shared/org-models'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { getOrgModel, getOrgModels, orgModelPlaceholder, orgRowToModel } from './org-models'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

type Provider = (typeof orgModelsTable.$inferSelect)['provider']

/** Compiles only when the local column holds exactly the provider types the backend sends, or null. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const providerColumnMatchesWire: Same<Provider, MemberOrgModel['provider'] | null> = true

const row = (id: string, name: string, wire: 'openai' | 'anthropic' = 'openai', provider: Provider = 'openai') => ({
  id,
  name,
  provider,
  vendor: null,
  description: null,
  wire,
  toolUsage: 1,
  isConfidential: 0,
  startWithReasoning: 0,
  reasoningEffort: null,
  supportsParallelToolCalls: 1,
  contextWindow: 200_000,
  imageSupport: null,
})

describe('org models DAL', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(resetTestDatabase)

  it('reads the stored org models by name, and one by its pick id', async () => {
    await getDb()
      .insert(orgModelsTable)
      .values([row('org:b', 'Zeta'), row('org:a', 'Alpha')])
    expect((await getOrgModels(getDb())).map(({ name }) => name)).toEqual(['Alpha', 'Zeta'])
    expect(await getOrgModel(getDb(), 'org:b')).toMatchObject({ name: 'Zeta' })
    expect(await getOrgModel(getDb(), 'org:none')).toBeUndefined()
  })

  it('runs an org model as a backend model named by its pick id, with no key or URL', () => {
    expect(orgRowToModel(row('org:a', 'Alpha'))).toMatchObject({
      id: 'org:a',
      provider: 'thunderbolt',
      model: 'org:a',
      vendor: null,
      apiKey: null,
      url: null,
      isSystem: 0,
      enabled: 1,
      contextWindow: 200_000,
    })
    expect(orgRowToModel(row('org:c', 'Claude', 'anthropic')).vendor).toBe('anthropic')
  })

  it("names an org model by its connection's provider, never as a device provider", () => {
    expect(providerColumnMatchesWire).toBe(true)
    const model = orgRowToModel(row('org:r', 'Router', 'openai', 'openrouter'))
    expect(model).toMatchObject({ provider: 'thunderbolt', vendor: null, orgProvider: 'openrouter' })
  })

  it('knows a row fetched before its provider was sent is Anthropic by its wire, and nothing more otherwise', () => {
    expect(orgRowToModel(row('org:c', 'Claude', 'anthropic', null)).orgProvider).toBe('anthropic')
    expect(orgRowToModel(row('org:o', 'Other', 'openai', null)).orgProvider).toBeNull()
  })

  it("knows nothing of a provider this build doesn't know, whatever its wire", () => {
    const unknown = 'newprovider' as Provider
    expect(orgRowToModel(row('org:n', 'New', 'openai', unknown)).orgProvider).toBeNull()
    expect(orgRowToModel(row('org:n', 'New', 'anthropic', unknown)).orgProvider).toBeNull()
  })

  it('stands in for a missing org model with one that is never ready', () => {
    expect(orgModelPlaceholder('org:gone')).toMatchObject({ id: 'org:gone', model: 'org:gone', enabled: 0 })
  })
})
