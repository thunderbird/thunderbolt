/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { createModel, getAllModels, getAvailableModels, updateModel } from '@/dal/models'
import { updateSettings } from '@/dal/settings'
import { saveIntegrationCredentials } from '@/dal/integrations'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { orgDisabledCatalogModelsTable, orgModelsTable } from '@/db/tables'
import { isModelReady } from '@/settings/models/model-policy'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { resetStore } from '@/test-utils/chat-store-mocks'
import { renderWithReactivity } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import { useChatStore } from './chat-store'
import { useLiveChatModels } from './use-live-chat-models'

const Harness = () => {
  useLiveChatModels()
  return null
}

const settle = () => act(async () => getClock().runAllAsync())
const modelIds = () =>
  useChatStore
    .getState()
    .models.map(({ id }) => id)
    .sort()

describe('live chat model availability', () => {
  const settings = useLocalSettingsStore.getState()
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    resetStore()
    useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })
    await createModel(getDb(), {
      id: 'oauth',
      name: 'Subscription',
      provider: 'tinfoil',
      model: 'test',
      oauthProvider: 'tinfoil',
      enabled: 1,
    })
    await createModel(getDb(), {
      id: 'byok',
      name: 'Own key',
      provider: 'tinfoil',
      model: 'test',
      apiKey: 'own-key',
      enabled: 1,
    })
    await saveIntegrationCredentials(getDb(), 'tinfoil', { access_token: 'account-token' }, true)
  })
  afterEach(() => {
    cleanup()
    resetStore()
    useLocalSettingsStore.setState(settings)
  })

  it.each(['disable', 'disconnect', 'reauth'] as const)(
    'updates an open chat after an external OAuth %s, preserves BYOK, and restores on reconnect',
    async (change) => {
      const { triggerChange } = renderWithReactivity(<Harness />, {
        tables: ['models', 'models_secrets', 'integrations_secrets'],
      })
      await settle()
      expect(modelIds()).toEqual(['byok', 'oauth'])
      await saveIntegrationCredentials(
        getDb(),
        'tinfoil',
        {
          access_token: change === 'disconnect' ? '' : 'account-token',
          reauth_required: change === 'reauth',
        },
        change !== 'disable',
      )
      triggerChange(['integrations_secrets'])
      await settle()
      expect(modelIds()).toEqual(['byok'])
      await saveIntegrationCredentials(getDb(), 'tinfoil', { access_token: 'reconnected-token' }, true)
      triggerChange(['integrations_secrets'])
      await settle()
      expect(modelIds()).toEqual(['byok', 'oauth'])
    },
  )

  it('observes per-model toggles and local key removal without navigation or sending', async () => {
    const { triggerChange } = renderWithReactivity(<Harness />, {
      tables: ['models', 'models_secrets', 'integrations_secrets'],
    })
    await settle()
    await updateModel(getDb(), 'byok', { enabled: 0 })
    triggerChange(['models'])
    await settle()
    expect(modelIds()).toEqual(['oauth'])
    await updateModel(getDb(), 'byok', { enabled: 1, apiKey: null })
    triggerChange(['models_secrets'])
    await settle()
    const model = useChatStore.getState().models.find(({ id }) => id === 'byok')!
    expect(model.apiKey).toBeNull()
    expect(isModelReady(model)).toBe(false)
  })

  it('drops a built-in model from an open chat once the org turns it off', async () => {
    await createModel(getDb(), {
      id: 'built-in',
      name: 'Built-in',
      // A provider Local mode keeps, so only the switch can hide it.
      provider: 'openai',
      model: 'glm-5-3',
      apiKey: 'built-in-key',
      isSystem: 1,
      enabled: 1,
    })
    // PowerSync watches the tables a query reads, so the switch table must be one of them.
    expect(getAvailableModels(getDb()).toSQL().sql).toContain('org_disabled_catalog_models')
    const { triggerChange } = renderWithReactivity(<Harness />, {
      tables: ['models', 'models_secrets', 'integrations_secrets', 'org_disabled_catalog_models'],
    })
    await settle()
    expect(modelIds()).toEqual(['built-in', 'byok', 'oauth'])
    await getDb().insert(orgDisabledCatalogModelsTable).values({ id: 'glm-5-3' })
    triggerChange(['org_disabled_catalog_models'])
    await settle()
    expect(modelIds()).toEqual(['byok', 'oauth'])
  })

  it('ignores callbacks after the chat surface unmounts', async () => {
    const { triggerChange, rerender } = renderWithReactivity(<Harness />, {
      tables: ['models', 'models_secrets', 'integrations_secrets'],
    })
    await settle()
    rerender(<></>)
    useChatStore.getState().setModels([])
    triggerChange(['integrations_secrets'])
    await settle()
    expect(modelIds()).toEqual([])
  })

  it('updates open chats when the Otari preview setting changes without deleting their models', async () => {
    await createModel(getDb(), {
      id: 'otari',
      name: 'Otari model',
      provider: 'otari',
      model: 'test',
      url: 'https://otari.example/api/v1',
      apiKey: 'otari-key',
      enabled: 1,
    })
    const { triggerChange } = renderWithReactivity(<Harness />, {
      tables: ['models', 'models_secrets', 'integrations_secrets', 'settings'],
    })
    await settle()
    expect(modelIds()).toEqual(['byok', 'oauth'])
    await updateSettings(getDb(), { experimental_feature_otari: true })
    triggerChange(['settings'])
    await settle()
    expect(modelIds()).toEqual(['byok', 'oauth', 'otari'])
    await updateSettings(getDb(), { experimental_feature_otari: false })
    triggerChange(['settings'])
    await settle()
    expect(modelIds()).toEqual(['byok', 'oauth'])
    expect((await getAllModels(getDb())).find(({ id }) => id === 'otari')?.enabled).toBe(1)
  })

  it('lists the org models first, live from the local org table', async () => {
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example/v1', localMode: false })
    const { triggerChange } = renderWithReactivity(<Harness />, { tables: ['models', 'org_models'] })
    await settle()
    expect(useChatStore.getState().orgModels).toEqual([])
    await getDb().insert(orgModelsTable).values({
      id: 'org:team',
      name: 'Team model',
      vendor: null,
      description: null,
      wire: 'openai',
      toolUsage: 1,
      isConfidential: 0,
      startWithReasoning: 0,
      reasoningEffort: null,
      supportsParallelToolCalls: 1,
      contextWindow: null,
      imageSupport: 'unsupported',
    })
    act(() => triggerChange(['org_models']))
    await settle()
    expect(useChatStore.getState().orgModels).toMatchObject([{ id: 'org:team', imageSupport: 'unsupported' }])
    expect(useChatStore.getState().models[0].id).toBe('org:team')
  })
})
