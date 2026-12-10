/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { eq } from 'drizzle-orm'
import { modelsTable, orgModelsTable, orgPoliciesTable } from '@/db/tables'
import { i18n } from '@/i18n'
import { createModel, getModel } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { v7 as uuidv7 } from 'uuid'
import { MemoryRouter } from 'react-router'
import ModelsPage from './index'
import { systemModelMenuMessage } from './model-detail'
import { http } from '@/lib/http'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { clearAuthToken, setAuthToken } from '@/lib/auth-token'
import { saveProviderConnection } from '@/dal/provider-connections'
import * as providerModels from '@/providers/models'
import * as modelsList from './models-list'

// The page consumes router state (the composer's "Add models" deep link), so
// it must render inside a router.
const renderModelsPage = () =>
  renderWithReactivity(
    <MemoryRouter>
      <ModelsPage />
    </MemoryRouter>,
    { tables: ['models'] },
  )

describe('ModelsPage reactivity', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  it('filters by name, model ID, and provider, and restores the list when search closes', async () => {
    await createModel(getDb(), {
      id: 'search-model',
      name: 'Work assistant',
      provider: 'openrouter',
      model: 'deepseek/flash',
      apiKey: 'test',
      enabled: 1,
      isSystem: 0,
    })
    await createModel(getDb(), {
      id: 'other-model',
      name: 'Other assistant',
      provider: 'openai',
      model: 'other',
      apiKey: 'test',
      enabled: 1,
      isSystem: 0,
    })
    renderModelsPage()
    await waitForElement(() => screen.queryByRole('button', { name: 'Open Work assistant' }))
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const input = screen.getByPlaceholderText('Search models')
    expect(input).toHaveFocus()
    for (const query of ['  WORK  ', 'deepseek/flash', 'OpenRouter']) {
      fireEvent.change(input, { target: { value: query } })
      await act(async () => {
        await getClock().tickAsync(100)
      })
      expect(screen.getByRole('button', { name: 'Open Work assistant' })).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Open Other assistant' })).toBeNull()
    }
    fireEvent.change(input, { target: { value: 'no match' } })
    await act(async () => {
      await getClock().tickAsync(100)
    })
    expect(screen.getByText('No matching models.')).toBeVisible()
    expect(screen.queryByText('No models yet')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(screen.getByRole('button', { name: 'Open Work assistant' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Open Other assistant' })).toBeVisible()
  })

  it('edits from the context menu and confirms removal before soft deleting', async () => {
    const id = 'context-model'
    await createModel(getDb(), {
      id,
      name: 'Menu model',
      provider: 'openai',
      model: 'test-model',
      apiKey: 'test',
      enabled: 1,
      isSystem: 0,
    })
    renderModelsPage()
    const row = await waitForElement(() => screen.queryByRole('button', { name: 'Open Menu model' }))
    fireEvent.contextMenu(row)
    fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Edit' })))
    expect(await waitForElement(() => screen.queryByRole('heading', { name: 'Edit Model' }))).toBeVisible()
    fireEvent.contextMenu(row)
    fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Remove' })))
    expect(await waitForElement(() => screen.queryByRole('alertdialog'))).toHaveTextContent('Delete Model')
    expect((await getModel(getDb(), id))?.deletedAt).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Delete$/ }))
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(await getModel(getDb(), id)).toBeNull()
    const stored = await getDb().select().from(modelsTable).where(eq(modelsTable.id, id)).get()
    expect(stored?.deletedAt).toBeTruthy()
  })

  it('shows only user models locally and restores hosted models after cloud sign-in', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })
    const db = getDb()
    await createModel(db, {
      id: 'hosted',
      name: 'Thunderbolt hosted model',
      provider: 'thunderbolt',
      model: 'hosted',
      isSystem: 1,
      enabled: 1,
    })
    await createModel(db, {
      id: 'managed-tinfoil',
      name: 'Thunderbolt private model',
      provider: 'tinfoil',
      model: 'managed',
      isSystem: 1,
      enabled: 1,
    })
    await createModel(db, {
      id: 'own-router',
      name: 'My OpenRouter model',
      provider: 'openrouter',
      model: 'own',
      apiKey: 'key',
      isSystem: 0,
      enabled: 1,
    })
    await createModel(db, {
      id: 'own-tinfoil',
      name: 'My disabled Tinfoil model',
      provider: 'tinfoil',
      model: 'own',
      apiKey: 'key',
      isSystem: 0,
      enabled: 0,
    })
    renderModelsPage()
    await waitForElement(() => screen.queryByText('My OpenRouter model'))
    expect(screen.queryByText('Thunderbolt hosted model')).not.toBeInTheDocument()
    expect(screen.queryByText('Thunderbolt private model')).not.toBeInTheDocument()
    expect(screen.getByText('My disabled Tinfoil model')).toBeInTheDocument()
    act(() => useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example/v1' }))
    expect(screen.queryByText('Thunderbolt hosted model')).not.toBeInTheDocument()
    act(() => setAuthToken('cloud-session'))
    expect(screen.getByText('Thunderbolt hosted model')).toBeInTheDocument()
    expect(screen.getByText('Thunderbolt private model')).toBeInTheDocument()
    act(() => clearAuthToken())
    expect(screen.queryByText('Thunderbolt hosted model')).not.toBeInTheDocument()
    expect(screen.queryByText('Thunderbolt private model')).not.toBeInTheDocument()
    expect(screen.getByText('My OpenRouter model')).toBeInTheDocument()
    expect((await getModel(db, 'hosted'))?.deletedAt).toBeNull()
  })

  it('updates when models table changes', async () => {
    const db = getDb()
    const modelId1 = uuidv7()
    await createModel(db, {
      id: modelId1,
      provider: 'openai',
      name: 'First Model',
      model: 'gpt-4',
      isSystem: 0,
      enabled: 1,
    })

    const { triggerChange } = renderModelsPage()

    await waitForElement(() => screen.queryByText('First Model'))
    expect(screen.getByText('First Model')).toBeInTheDocument()

    const modelId2 = uuidv7()
    await createModel(db, {
      id: modelId2,
      provider: 'anthropic',
      name: 'Second Model',
      model: 'claude-3',
      isSystem: 0,
      enabled: 1,
    })
    triggerChange(['models'])

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.getByText('Second Model')).toBeInTheDocument()
  })
})

describe('add model form', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  it('keeps catalog search and selection updates inside the aside', async () => {
    const id = await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Catalog account',
      authMethod: 'api_key',
      credentials: { apiKey: 'test-key' },
    })
    await providerModels.addProviderModels(getDb(), id, [{ id: 'saved', name: 'Saved model' }])
    const fetch = spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([
      { id: 'one', name: 'First model' },
      { id: 'two', name: 'Second model' },
    ])
    const list = spyOn(modelsList, 'ModelsList')
    try {
      renderModelsPage()
      await waitForElement(() => screen.queryByRole('button', { name: 'Open Saved model' }))
      fireEvent.click(screen.getByRole('button', { name: 'New Model' }))
      fireEvent.click(await waitForElement(() => screen.queryByRole('combobox', { name: 'Connection' })))
      fireEvent.click(await waitForElement(() => screen.queryByRole('option', { name: /Catalog account/ })))
      await waitForElement(() => screen.queryByRole('combobox', { name: 'Models' }))
      await act(async () => {
        await getClock().runAllAsync()
      })
      fireEvent.click(screen.getByRole('combobox', { name: 'Models' }))
      await waitForElement(() => screen.queryByRole('option', { name: /First model/ }))
      list.mockClear()
      fireEvent.change(screen.getByPlaceholderText('Search models…'), { target: { value: 'two' } })
      await act(async () => {
        await getClock().runAllAsync()
      })
      expect(screen.queryByRole('option', { name: /First model/ })).toBeNull()
      fireEvent.click(screen.getByRole('option', { name: /Second model/ }))
      expect(screen.getByRole('option', { name: /Second model/ }).querySelector('svg')).not.toBeNull()
      expect(list).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Open Saved model' })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Open Saved model' }))
      expect(screen.queryByRole('combobox', { name: 'Models' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'New Model' }))
      fireEvent.click(await waitForElement(() => screen.queryByRole('combobox', { name: 'Connection' })))
      fireEvent.click(await waitForElement(() => screen.queryByRole('option', { name: /Catalog account/ })))
      await waitForElement(() => screen.queryByRole('combobox', { name: 'Models' }))
      await act(async () => {
        await getClock().runAllAsync()
      })
      fireEvent.click(screen.getByRole('combobox', { name: 'Models' }))
      expect(await waitForElement(() => screen.queryByRole('option', { name: /Second model/ }))).toBeTruthy()
      expect(screen.getByRole('option', { name: /Second model/ }).querySelector('svg')).toBeNull()
      expect(screen.getByPlaceholderText('Search models…')).toHaveValue('')
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      list.mockRestore()
      fetch.mockRestore()
    }
  })

  it('disables Add Model while required fields are empty', async () => {
    renderModelsPage()

    fireEvent.click(screen.getByRole('button', { name: 'New Model' }))
    await waitForElement(() => screen.queryByRole('heading', { name: 'Add Model' }))

    // Scope to the aside — the empty-state card renders its own "Add Model"
    // button on the page behind the panel.
    const panel = screen.getByRole('complementary')
    expect(within(panel).getByRole('button', { name: 'Add models' })).toBeDisabled()
    expect(within(panel).queryByRole('button', { name: 'Refresh model catalog' })).not.toBeInTheDocument()
  })

  it('names the provider dropdown after its label', async () => {
    renderModelsPage()

    fireEvent.click(screen.getByRole('button', { name: 'New Model' }))
    await waitForElement(() => screen.queryByRole('heading', { name: 'Add Model' }))

    const panel = screen.getByRole('complementary')
    expect(within(panel).getByRole('combobox', { name: 'Connection' })).toBeInTheDocument()
  })
})

describe('model card action menu', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  /** Open the row detail, then its Radix actions menu (pointerdown, not click). */
  const openMenuForModel = async (modelName: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Open ${modelName}` }))
    await act(async () => {
      fireEvent.pointerDown(screen.getByLabelText('More'), { button: 0 })
    })
  }

  it('offers Edit and Delete for user-added models', async () => {
    const db = getDb()
    await createModel(db, {
      id: uuidv7(),
      provider: 'openai',
      name: 'User Model',
      model: 'gpt-4',
      isSystem: 0,
      enabled: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('User Model'))

    await openMenuForModel('User Model')

    expect(await screen.findByText('Edit')).toBeInTheDocument()
    expect(screen.getByText('Delete')).toBeInTheDocument()
    expect(screen.queryByText(i18n._(systemModelMenuMessage))).not.toBeInTheDocument()
  })

  it('explains instead of offering Edit/Delete for built-in models', async () => {
    const db = getDb()
    await createModel(db, {
      id: uuidv7(),
      provider: 'thunderbolt',
      name: 'Built-in Model',
      model: 'built-in',
      isSystem: 1,
      enabled: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('Built-in Model'))

    await openMenuForModel('Built-in Model')

    expect(await screen.findByText(i18n._(systemModelMenuMessage))).toBeInTheDocument()
    expect(screen.queryByText('Edit')).not.toBeInTheDocument()
    expect(screen.queryByText('Delete')).not.toBeInTheDocument()
  })

  it('keeps cards concise and opens model configuration in the detail panel', async () => {
    const db = getDb()
    await createModel(db, {
      id: uuidv7(),
      provider: 'openai',
      name: 'Concise Model',
      model: 'gpt-detail-only',
      isSystem: 0,
      enabled: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('Concise Model'))

    const card = screen.getByText('Concise Model').closest('[data-slot="card"]') as HTMLElement
    expect(within(card).getByText('OpenAI')).toBeInTheDocument()
    expect(within(card).queryByText('gpt-detail-only')).not.toBeInTheDocument()
    expect(within(card).queryByLabelText('More')).not.toBeInTheDocument()
    expect(within(card).getByRole('switch', { name: 'Disable Concise Model' })).toBeInTheDocument()

    fireEvent.click(within(card).getByRole('button', { name: 'Open Concise Model' }))

    expect(screen.getByText('gpt-detail-only')).toBeInTheDocument()
    expect(screen.getByLabelText('More')).toBeInTheDocument()
  })

  it('brands system-managed Tinfoil transport models as Thunderbolt', async () => {
    const db = getDb()
    await createModel(db, {
      id: uuidv7(),
      provider: 'tinfoil',
      name: 'GLM 5.2',
      model: 'glm-5-2',
      isSystem: 1,
      enabled: 1,
      isConfidential: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('GLM 5.2'))

    const card = screen.getByText('GLM 5.2').closest('[data-slot="card"]') as HTMLElement
    expect(within(card).getByText('Thunderbolt')).toBeInTheDocument()
    expect(within(card).queryByText('Tinfoil')).not.toBeInTheDocument()
  })

  it('swaps the detail panel to an inline edit form and back on cancel', async () => {
    const db = getDb()
    await createModel(db, {
      id: uuidv7(),
      provider: 'openai',
      name: 'Editable Model',
      model: 'gpt-4',
      isSystem: 0,
      enabled: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('Editable Model'))

    await openMenuForModel('Editable Model')
    fireEvent.click(await screen.findByText('Edit'))

    // The edit form replaces the detail content inside the same panel — no
    // separate dialog opens.
    expect(await screen.findByRole('heading', { name: 'Edit Model' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('Editable Model')
    expect(document.querySelector('[data-slot="responsive-modal-content"]')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('heading', { name: 'Edit Model' })).not.toBeInTheDocument()
    expect(screen.getByText('gpt-4')).toBeInTheDocument()
  })

  it('keeps credentials out of the model editor and offers a model selector', async () => {
    const db = getDb()
    const providerConnectionId = await saveProviderConnection(db, {
      provider: 'openai',
      name: 'Work',
      authMethod: 'api_key',
      credentials: { apiKey: 'sk-secret-123' },
    })
    await createModel(db, {
      id: uuidv7(),
      provider: 'openai',
      name: 'Keyed Model',
      model: 'gpt-4',
      providerConnectionId,
      isSystem: 0,
      enabled: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('Keyed Model'))

    await openMenuForModel('Keyed Model')
    fireEvent.click(await screen.findByText('Edit'))
    await waitForElement(() => screen.queryByRole('heading', { name: 'Edit Model' }))

    expect(screen.getByRole('link', { name: 'Manage provider connection' })).toBeInTheDocument()
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('URL')).not.toBeInTheDocument()

    // The model field is a dropdown seeded with the stored model id.
    const modelTrigger = screen.getByRole('combobox')
    expect(modelTrigger).toHaveTextContent('gpt-4')
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument()
  })

  it('offers credential repair for a legacy custom model without revealing its saved key', async () => {
    await createModel(getDb(), {
      id: 'legacy-custom',
      provider: 'custom',
      name: 'Legacy endpoint',
      model: 'old',
      url: 'https://old.example/v1',
      apiKey: 'saved-secret',
      enabled: 1,
      isSystem: 0,
    })
    renderModelsPage()
    await waitForElement(() => screen.queryByText('Legacy endpoint'))
    await openMenuForModel('Legacy endpoint')
    fireEvent.click(await screen.findByText('Edit'))
    await waitForElement(() => screen.queryByRole('heading', { name: 'Edit Model' }))
    expect(screen.getByLabelText('URL')).toHaveValue('https://old.example/v1')
    expect(screen.getByLabelText('API Key')).toHaveValue('')
    expect(screen.queryByRole('link', { name: 'Manage provider connection' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear saved API key' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await getClock().runAllAsync()
    })
    expect((await getModel(getDb(), 'legacy-custom'))?.apiKey).toBeNull()
  })

  it('does not request a provider catalog merely by opening edit', async () => {
    const db = getDb()
    await createModel(db, {
      id: uuidv7(),
      provider: 'openai',
      name: 'Private Key Model',
      model: 'gpt-4',
      apiKey: 'sk-never-send',
      isSystem: 0,
      enabled: 1,
    })
    const getSpy = spyOn(http, 'get')

    try {
      renderModelsPage()
      await waitForElement(() => screen.queryByText('Private Key Model'))
      await openMenuForModel('Private Key Model')
      fireEvent.click(await screen.findByText('Edit'))
      await screen.findByRole('heading', { name: 'Edit Model' })

      expect(getSpy).not.toHaveBeenCalled()
    } finally {
      getSpy.mockRestore()
    }
  })

  it('saves name-only edits without requiring a new connection test', async () => {
    const db = getDb()
    const id = uuidv7()
    await createModel(db, {
      id,
      provider: 'openai',
      name: 'Old Name',
      model: 'gpt-4',
      apiKey: 'sk-saved',
      isSystem: 0,
      enabled: 1,
    })

    renderModelsPage()
    await waitForElement(() => screen.queryByText('Old Name'))
    await openMenuForModel('Old Name')
    fireEvent.click(await screen.findByText('Edit'))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'New Name' } })
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeEnabled()

    await act(async () => {
      fireEvent.click(save)
      await getClock().runAllAsync()
    })

    expect((await getModel(db, id))?.name).toBe('New Name')
    expect((await getModel(db, id))?.apiKey).toBe('sk-saved')
  })
})

describe('ModelsPage with org models', () => {
  const orgRow = {
    id: 'org:team-model',
    name: 'Team model',
    provider: 'openrouter' as const,
    vendor: null,
    description: null,
    wire: 'openai' as const,
    toolUsage: 1,
    isConfidential: 0,
    startWithReasoning: 0,
    reasoningEffort: null,
    supportsParallelToolCalls: 1,
    contextWindow: null,
    imageSupport: null,
  }
  let previous: ReturnType<typeof useLocalSettingsStore.getState>

  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
    previous = useLocalSettingsStore.getState()
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example/v1', localMode: false })
    await getDb().insert(orgModelsTable).values(orgRow)
  })

  afterEach(() => {
    cleanup()
    useLocalSettingsStore.setState(previous)
  })

  const renderPage = () =>
    renderWithReactivity(
      <MemoryRouter>
        <ModelsPage />
      </MemoryRouter>,
      { tables: ['models', 'org_models'] },
    )

  it('lists an org model read-only under Organization, with no switch and no empty state', async () => {
    renderPage()
    const row = await waitForElement(() => screen.queryByRole('button', { name: 'Open Team model' }))
    // The section label, and the badge on the row.
    expect(screen.getAllByText('Organization')).toHaveLength(2)
    expect(within(row).getByText('Organization')).toBeInTheDocument()
    expect(within(row).getByText('OpenRouter')).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: /Team model/ })).toBeNull()
    expect(screen.queryByText('No models yet')).toBeNull()
  })

  it('finds an org model by name', async () => {
    await createModel(getDb(), {
      id: 'own',
      name: 'My own model',
      provider: 'openai',
      model: 'gpt',
      apiKey: 'test',
      enabled: 1,
      isSystem: 0,
    })
    renderPage()
    await waitForElement(() => screen.queryByRole('button', { name: 'Open Team model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'team' } })
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.getByRole('button', { name: 'Open Team model' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open My own model' })).toBeNull()
  })

  it('opens an org model with no menu and no org id, as managed by the organization', async () => {
    renderPage()
    fireEvent.click(await waitForElement(() => screen.queryByRole('button', { name: 'Open Team model' })))
    const notice = await waitForElement(() => screen.queryByText('Managed by your organization'))
    expect(notice).toBeInTheDocument()
    expect(screen.getAllByText('OpenRouter')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
    expect(screen.queryByText(/org:team-model/)).toBeNull()
  })
})

describe('ModelsPage when the org turns personal models off', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
    await getDb().insert(orgPoliciesTable).values({ id: 'personal_models_allowed', value: 'false' })
  })

  afterEach(() => {
    cleanup()
  })

  const renderPage = () =>
    renderWithReactivity(
      <MemoryRouter>
        <ModelsPage />
      </MemoryRouter>,
      { tables: ['models', 'org_policies'] },
    )

  it('keeps the member’s own models listed, with no New Model', async () => {
    await createModel(getDb(), {
      id: 'own',
      name: 'My own model',
      provider: 'openai',
      model: 'gpt',
      apiKey: 'test',
      enabled: 1,
      isSystem: 0,
    })
    renderPage()
    await waitForElement(() => screen.queryByRole('button', { name: 'Open My own model' }))
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.getByRole('heading', { name: 'Models' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New Model' })).toBeNull()
  })

  it('shows the empty state without its Add Model button', async () => {
    renderPage()
    await waitForElement(() => screen.queryByText('No models yet'))
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.queryByRole('button', { name: 'Add Model' })).toBeNull()
  })
})
