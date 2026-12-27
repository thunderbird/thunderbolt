/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createTestDb } from '@/test-utils/db'
import { defaultModels } from '@shared/defaults/models'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { managedAgentModels } from './managed-models'
import { loadInferencePrice } from './usage-ledger'

type TestDatabase = Awaited<ReturnType<typeof createTestDb>>['db']

describe('managed model backend coverage', () => {
  let database: TestDatabase
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    const testDb = await createTestDb()
    database = testDb.db
    cleanup = testDb.cleanup
  })

  afterEach(async () => {
    await cleanup()
  })

  it('prices the direct model under its upstream id', async () => {
    expect(await loadInferencePrice(database, { provider: 'anthropic', model: 'claude-opus-5-5' })).not.toBeNull()
  })

  it.each(['glm-5-2', 'deepseek-v4-flash', 'glm-5-3-flash'])(
    'keeps the price of the legacy confidential model %s',
    async (model) => {
      expect(await loadInferencePrice(database, { provider: 'tinfoil', model })).not.toBeNull()
    },
  )

  it('prices every confidential catalog model', async () => {
    const confidentialModels = defaultModels.filter(({ isConfidential }) => isConfidential === 1)

    expect(confidentialModels.map(({ model }) => model)).toEqual(['deepseek-v4-1-flash', 'glm-5-3', 'kimi-k3-1-pro'])
    for (const { model } of confidentialModels) {
      expect(await loadInferencePrice(database, { provider: 'tinfoil', model })).not.toBeNull()
    }
  })

  it('keeps the hosted agent on Opus, with a price', async () => {
    const identity = managedAgentModels.get('claude-opus-5-5')
    expect(identity).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' })
    expect(await loadInferencePrice(database, identity!)).not.toBeNull()
  })
})
