/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { useConfigStore } from '@/api/config-store'
import { getAllModels } from '@/dal'
import { resetTestDatabase, seedModelsPayload, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockHttpClient } from '@/test-utils/http-client'
import { defaultModelId, defaultModels, defaultModelsVersion } from '@shared/defaults/models'
import { refreshConfigModels } from './use-refresh-models-on-sign-in'

const modelsPayload = { version: defaultModelsVersion, defaultModelId, data: defaultModels, imageSupport: {} }

describe('refreshConfigModels', () => {
  const originalSettings = useLocalSettingsStore.getState()

  beforeAll(async () => {
    await setupTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
    useLocalSettingsStore.setState({ cloudUrl: 'http://test-api.local', syncEnabled: false })
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  afterEach(() => {
    useLocalSettingsStore.setState(originalSettings)
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  it('applies the models a Local mode device gets once signed in', async () => {
    await refreshConfigModels(getDb(), createMockHttpClient({ defaults: { models: modelsPayload } }))

    expect((await getAllModels(getDb())).map(({ id }) => id).sort()).toEqual(defaultModels.map(({ id }) => id).sort())
  })

  it.each([
    ['settled', 'synced', true],
    ['still partial', 'timed_out', false],
  ] as const)('applies a newer lineup over existing rows only once sync has %s', async (_label, outcome, applied) => {
    await reconcileDefaults(getDb(), {
      models: { ...seedModelsPayload, version: defaultModelsVersion - 1, data: defaultModels.slice(0, 1) },
    })

    await refreshConfigModels(
      getDb(),
      createMockHttpClient({ defaults: { models: modelsPayload } }),
      async () => outcome,
    )

    expect((await getAllModels(getDb())).length === defaultModels.length).toBe(applied)
  })

  it('leaves the models alone when the answer carries none', async () => {
    await refreshConfigModels(getDb(), createMockHttpClient({ builtInAgentEnabled: true }))

    expect(await getAllModels(getDb())).toEqual([])
  })
})
