/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgModel, orgPolicy, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { defaultModels } from '@shared/defaults/models'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { getConfigModels } from './builtin-models'
import { seedOrgModels } from './seed-models'

describe('getConfigModels', () => {
  let env: Awaited<ReturnType<typeof createTestDb>>

  beforeEach(async () => {
    env = await createTestDb()
    await seedOrgModels(env.db)
  })

  afterEach(async () => {
    await env.cleanup()
  })

  const addAdminModels = async () => {
    const orgId = getCurrentOrganizationId()
    await env.db.insert(orgProviderConnection).values({
      id: 'admin-conn',
      orgId,
      provider: 'anthropic',
      name: 'Mine',
      url: 'https://api.anthropic.com',
      origin: 'admin',
    })
    await env.db.insert(orgModel).values(
      ['Zeta', 'Alpha'].map((name) => ({
        id: `admin-${name}`,
        orgId,
        origin: 'admin' as const,
        providerConnectionId: 'admin-conn',
        model: `upstream-${name}`,
        name,
        imageSupport: 'supported' as const,
      })),
    )
  }

  it('lists the seeded models in the bundle order, then admin ones by name', async () => {
    await addAdminModels()
    const { data } = await getConfigModels(env.db, { isMember: true })
    expect(data.map(({ name }) => name)).toEqual([...defaultModels.map(({ name }) => name), 'Alpha', 'Zeta'])
  })

  it('ships an admin model as Anthropic-vendored on its row id, with its image support', async () => {
    await addAdminModels()
    const { data, imageSupport } = await getConfigModels(env.db, { isMember: true })
    expect(data.at(-1)).toMatchObject({
      id: 'admin-Zeta',
      provider: 'thunderbolt',
      vendor: 'anthropic',
      isSystem: 1,
      enabled: 1,
    })
    expect(imageSupport['admin-Zeta']).toBe('supported')
  })

  it('ships an admin model on the Tinfoil connection as a confidential Tinfoil model on its upstream id', async () => {
    const orgId = getCurrentOrganizationId()
    await env.db.insert(orgProviderConnection).values({
      id: 'tinfoil-conn',
      orgId,
      provider: 'tinfoil',
      name: 'Tinfoil',
      url: 'https://inference.tinfoil.sh/v1',
      origin: 'deployment',
    })
    await env.db.insert(orgModel).values({
      id: 'admin-qwen',
      orgId,
      origin: 'admin',
      providerConnectionId: 'tinfoil-conn',
      model: 'qwen-vl',
      name: 'Qwen VL',
      isConfidential: true,
      contextWindow: 128_000,
    })
    const { data } = await getConfigModels(env.db, { isMember: true })
    expect(data.find(({ id }) => id === 'admin-qwen')).toMatchObject({
      provider: 'tinfoil',
      model: 'qwen-vl',
      vendor: null,
      isConfidential: 1,
      contextWindow: 128_000,
    })
  })

  it('names an admin model as the default when it is picked', async () => {
    await addAdminModels()
    await env.db
      .insert(orgPolicy)
      .values({ orgId: getCurrentOrganizationId(), key: 'default_model_id', value: 'admin-Alpha' })
    expect((await getConfigModels(env.db, { isMember: true })).defaultModelId).toBe('admin-Alpha')
  })

  it('keeps a model whose connection was never set, as the bundle does', async () => {
    const { data } = await getConfigModels(env.db, { isMember: false })
    expect(data).toHaveLength(defaultModels.length)
  })
})
