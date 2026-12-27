/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgModel, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import {
  defaultModelImageSupport,
  defaultModelKimiK31Pro,
  defaultModelOpus55,
  defaultModels,
} from '@shared/defaults/models'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { seedOrgModels } from './seed-models'

describe('seedOrgModels', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  const orgId = () => getCurrentOrganizationId()
  const models = () => db.select().from(orgModel).orderBy(orgModel.catalogModel)
  const modelOf = async (slug: string) => (await models()).find((row) => row.catalogModel === slug)

  const addConnection = (provider: 'anthropic' | 'tinfoil', deletedAt: Date | null = null) =>
    db.insert(orgProviderConnection).values({
      id: `conn-${provider}`,
      orgId: orgId(),
      provider,
      name: provider,
      url: `https://${provider}.example.test`,
      origin: 'deployment',
      deletedAt,
    })

  it('seeds every bundled model on its deployment connection, Everyone, with the bundled settings', async () => {
    await addConnection('anthropic')
    await addConnection('tinfoil')
    await seedOrgModels(db)

    const rows = await models()
    expect(rows).toHaveLength(defaultModels.length)
    for (const model of defaultModels) {
      const row = rows.find((candidate) => candidate.catalogModel === model.model)
      expect(row).toMatchObject({
        id: model.id,
        origin: 'deployment',
        visibility: 'everyone',
        enabled: true,
        name: model.name,
        vendor: model.vendor,
        description: model.description,
        contextWindow: model.contextWindow,
        toolUsage: model.toolUsage === 1,
        isConfidential: model.isConfidential === 1,
        supportsParallelToolCalls: model.supportsParallelToolCalls === 1,
        imageSupport: defaultModelImageSupport[model.id],
        providerConnectionId: model.provider === 'tinfoil' ? 'conn-tinfoil' : 'conn-anthropic',
      })
      expect(row?.updatedAt).toEqual(row?.createdAt as Date)
    }
  })

  it('maps Opus to its upstream id and output limit, and Tinfoil models to their slug', async () => {
    await seedOrgModels(db)
    expect(await modelOf(defaultModelOpus55.model)).toMatchObject({
      model: 'claude-opus-5-5',
      maxOutputTokens: 128_000,
    })
    expect(await modelOf(defaultModelKimiK31Pro.model)).toMatchObject({ model: 'kimi-k3-1-pro', maxOutputTokens: null })
  })

  it('fills a switch row in place with the bundled id, keeping its enabled flag', async () => {
    await addConnection('anthropic')
    await db.insert(orgModel).values({
      id: 'switch-1',
      orgId: orgId(),
      origin: 'deployment',
      catalogModel: defaultModelOpus55.model,
      enabled: false,
    })
    await seedOrgModels(db)

    const rows = (await models()).filter((row) => row.catalogModel === defaultModelOpus55.model)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: defaultModelOpus55.id,
      name: defaultModelOpus55.name,
      enabled: false,
      visibility: 'everyone',
      providerConnectionId: 'conn-anthropic',
    })
  })

  it('leaves the connection null when its key was never set, and binds it on a later boot without a change mark', async () => {
    await seedOrgModels(db)
    const before = await modelOf(defaultModelOpus55.model)
    expect(before?.providerConnectionId).toBeNull()

    await addConnection('anthropic')
    await seedOrgModels(db)
    const after = await modelOf(defaultModelOpus55.model)
    expect(after?.providerConnectionId).toBe('conn-anthropic')
    expect(after?.updatedAt).toEqual(before?.updatedAt as Date)
  })

  it('never binds to a removed connection', async () => {
    await addConnection('anthropic', new Date())
    await seedOrgModels(db)
    expect((await modelOf(defaultModelOpus55.model))?.providerConnectionId).toBeNull()
  })

  it('does not seed a deleted row again, nor overwrite an admin edit', async () => {
    await addConnection('anthropic')
    await seedOrgModels(db)
    await db.update(orgModel).set({ deletedAt: new Date() }).where(eq(orgModel.catalogModel, defaultModelOpus55.model))
    await db
      .update(orgModel)
      .set({ name: 'Renamed', visibility: 'members' })
      .where(eq(orgModel.catalogModel, defaultModelKimiK31Pro.model))
    const snapshot = await models()

    await seedOrgModels(db)
    expect(await models()).toEqual(snapshot)
    expect((await modelOf(defaultModelOpus55.model))?.deletedAt).not.toBeNull()
  })

  it('does not move a row off its connection', async () => {
    await addConnection('anthropic')
    await seedOrgModels(db)
    await db
      .update(orgProviderConnection)
      .set({ deletedAt: new Date() })
      .where(eq(orgProviderConnection.id, 'conn-anthropic'))
    await seedOrgModels(db)
    expect((await modelOf(defaultModelOpus55.model))?.providerConnectionId).toBe('conn-anthropic')
  })

  it('never binds a row with no connection to a removed one, and binds it once a live one exists', async () => {
    await seedOrgModels(db)
    await addConnection('anthropic', new Date())
    await seedOrgModels(db)
    expect((await modelOf(defaultModelOpus55.model))?.providerConnectionId).toBeNull()
    await db.update(orgProviderConnection).set({ deletedAt: null })
    await seedOrgModels(db)
    expect((await modelOf(defaultModelOpus55.model))?.providerConnectionId).toBe('conn-anthropic')
  })

  it('is idempotent across boots', async () => {
    await addConnection('tinfoil')
    await seedOrgModels(db)
    const first = await models()
    await seedOrgModels(db)
    await seedOrgModels(db)
    expect(await models()).toEqual(first)
  })
})
