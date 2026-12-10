/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { getDb } from '@/db/database'
import { modelsSecretsTable } from '@/db/tables'
import { getAllModels, updateModel } from '@/dal'
import { saveProviderConnection, updateProviderConnection } from '@/dal/provider-connections'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import * as providerModels from '@/providers/models'
import { getClock } from '@/testing-library'
import { clearIdentityScopedMemory } from '@/lib/identity-memory'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { createTestProvider } from '@/test-utils/test-provider'
import { AddProviderModels, type AddProviderModelsState } from './add-provider-models'
import { useAddProviderModels } from './use-add-provider-models'

const saved = mock(() => {})
const Picker = () => <AddProviderModels {...useAddProviderModels({ isOpen: true, onClose: saved })} />
const renderPicker = () =>
  renderWithReactivity(<Picker />, {
    route: '/settings/models',
    tables: ['provider_connections', 'provider_connection_secrets', 'models'],
  })
const settle = async () => {
  await act(async () => {
    await getClock().runAllAsync()
  })
}
const chooseConnection = async (name: string) => {
  fireEvent.click(await waitForElement(() => screen.queryByRole('combobox', { name: 'Connection' })))
  fireEvent.click(await waitForElement(() => screen.queryByRole('option', { name: new RegExp(name) })))
  await settle()
}

const modelOption = (name: string) => screen.getByRole('option', { name: new RegExp(name) })
const modelIsTicked = (name: string) => modelOption(name).querySelector('svg') !== null
const openModels = async () =>
  fireEvent.click(await waitForElement(() => screen.queryByRole('combobox', { name: 'Models' })))
const toggleModel = async (name: string) => {
  if (!screen.queryByPlaceholderText('Search models…')) {
    await openModels()
  }
  fireEvent.click(await waitForElement(() => screen.queryByRole('option', { name: new RegExp(name) })))
}

describe('connection model picker', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    saved.mockClear()
  })
  afterEach(() => {
    cleanup()
    mock.restore()
  })

  it('searches a catalog, keeps selections across searches, and adds several models without duplicating credentials', async () => {
    const id = await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Personal account',
      authMethod: 'api_key',
      credentials: { apiKey: 'device-secret' },
    })
    spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([
      { id: 'one', name: 'First model' },
      { id: 'two', name: 'Second model' },
    ])
    renderPicker()
    await chooseConnection('Personal account')
    await toggleModel('First model')
    fireEvent.change(screen.getByPlaceholderText('Search models…'), { target: { value: 'two' } })
    await settle()
    expect(screen.queryByRole('option', { name: /First model/ })).not.toBeInTheDocument()
    await toggleModel('Second model')
    fireEvent.change(screen.getByPlaceholderText('Search models…'), { target: { value: '' } })
    await settle()
    expect(modelIsTicked('First model')).toBe(true)
    expect(screen.getByRole('combobox', { name: 'Models' })).toHaveTextContent('2 models selected')
    fireEvent.click(screen.getByRole('button', { name: 'Add models' }))
    await settle()
    const models = await getAllModels(getDb())
    expect(models.map((model) => model.model).sort()).toEqual(['one', 'two'])
    expect(models.every((model) => model.providerConnectionId === id)).toBe(true)
    expect(models.every((model) => model.toolUsage === 1)).toBe(true)
    expect(await getDb().select().from(modelsSecretsTable)).toEqual([])
    expect(saved).toHaveBeenCalledTimes(1)
  })

  it('marks an existing disabled model as added without changing its preferences', async () => {
    const id = await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Existing',
      authMethod: 'api_key',
      credentials: { apiKey: 'key' },
    })
    const [modelId] = await providerModels.addProviderModels(getDb(), id, [{ id: 'one', name: 'Original' }])
    await updateModel(getDb(), modelId, { enabled: 0, name: 'My name', toolUsage: 0 })
    spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([{ id: 'one', name: 'Catalog name' }])
    renderPicker()
    await chooseConnection('Existing')
    await openModels()
    const option = await waitForElement(() => screen.queryByRole('option', { name: /Catalog name/ }))
    expect(modelIsTicked('Catalog name')).toBe(true)
    expect(option).toHaveAttribute('aria-disabled', 'true')
    expect(option).toHaveTextContent('Added: one')
    expect(screen.getByRole('button', { name: 'Add models' })).toBeDisabled()
    expect((await getAllModels(getDb()))[0]).toMatchObject({ enabled: 0, name: 'My name', toolUsage: 0 })
  })

  it('clears selected models when switching connections and never fetches a disabled connection', async () => {
    await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'First',
      authMethod: 'api_key',
      credentials: { apiKey: 'one' },
    })
    const disabled = await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Disabled',
      authMethod: 'api_key',
      credentials: { apiKey: 'two' },
    })
    await updateProviderConnection(getDb(), disabled, { enabled: false })
    const fetch = spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([{ id: 'model', name: 'A model' }])
    renderPicker()
    await chooseConnection('First')
    await toggleModel('A model')
    await chooseConnection('Disabled')
    expect(screen.getByRole('button', { name: 'Add models' })).toBeDisabled()
    expect(screen.getByText('Enable this connection to add models.')).toBeInTheDocument()
    expect(fetch.mock.calls.some((call) => call[1] === disabled)).toBe(false)
    await chooseConnection('First')
    await openModels()
    await waitForElement(() => screen.queryByRole('option', { name: /A model/ }))
    expect(modelIsTicked('A model')).toBe(false)
    expect(screen.getByRole('combobox', { name: 'Models' })).toHaveTextContent('Choose models')
  })

  it('enables tools for manually entered models without an opt-in', async () => {
    await saveProviderConnection(getDb(), {
      provider: 'custom',
      name: 'Local server',
      authMethod: 'api_key',
      url: 'http://localhost:11434/v1',
      credentials: {},
    })
    const fetch = spyOn(providerModels, 'fetchProviderModels').mockRejectedValue(new Error('No catalog'))
    renderPicker()
    await chooseConnection('Local server')
    expect(await waitForElement(() => screen.queryByRole('alert'))).toHaveTextContent('Could not load')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }))
    await settle()
    expect(fetch).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Enter a model ID' }))
    fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: '  local-model  ' } })
    expect(screen.queryByRole('checkbox', { name: /Enable tools/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add models' }))
    await settle()
    expect((await getAllModels(getDb()))[0]?.model).toBe('local-model')
    expect((await getAllModels(getDb()))[0]?.toolUsage).toBe(1)
  })

  it('warns only for models that explicitly lack tools and preserves their capabilities', async () => {
    await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Mixed catalog',
      authMethod: 'api_key',
      credentials: { apiKey: 'test' },
    })
    spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([
      { id: 'yes', name: 'Supported', supports_tools: true },
      { id: 'no', name: 'Unsupported', supports_tools: false },
      { id: 'unknown', name: 'Unknown' },
    ])
    renderPicker()
    await chooseConnection('Mixed catalog')
    await toggleModel('Supported')
    expect(screen.queryByRole('status')).toBeNull()
    await toggleModel('Unsupported')
    expect(screen.getByRole('status')).toHaveTextContent('Unsupported')
    expect(screen.getByRole('status')).toHaveTextContent('do not support tools')
    await toggleModel('Unsupported')
    expect(screen.queryByRole('status')).toBeNull()
    await toggleModel('Unsupported')
    await toggleModel('Unknown')
    fireEvent.click(screen.getByRole('button', { name: 'Add models' }))
    await settle()
    expect(Object.fromEntries((await getAllModels(getDb())).map((model) => [model.model, model.toolUsage]))).toEqual({
      yes: 1,
      no: 0,
      unknown: 1,
    })
  })

  it.each(['cancel', 'unmount', 'switch', 'identity change'] as const)(
    'does not save queued selections after %s',
    async (action) => {
      const id = await saveProviderConnection(getDb(), {
        provider: 'openai',
        name: 'Account',
        authMethod: 'api_key',
        credentials: { apiKey: 'key' },
      })
      spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([{ id: 'model' }])
      const started = Promise.withResolvers<void>()
      const proceed = Promise.withResolvers<void>()
      const addModels = providerModels.addProviderModels
      spyOn(providerModels, 'addProviderModels').mockImplementationOnce(async (...args) => {
        started.resolve()
        await proceed.promise
        return addModels(...args)
      })
      const { result, unmount } = renderHook(() => useAddProviderModels({ isOpen: true, onClose: saved }), {
        wrapper: createTestProvider(),
      })
      await settle()
      act(() => result.current.changeConnection(id))
      await settle()
      act(() => result.current.toggleModel('model'))
      act(() => result.current.submit())
      await started.promise
      if (action === 'unmount') {
        unmount()
      } else if (action === 'identity change') {
        act(() => clearIdentityScopedMemory())
      } else if (action === 'cancel') {
        act(() => result.current.onCancel())
      } else {
        act(() => result.current.changeConnection('another-account'))
      }
      proceed.resolve()
      await settle()
      expect(await getAllModels(getDb())).toEqual([])
      expect(saved).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 0)
      if (action === 'switch') {
        expect(result.current.connectionId).toBe('another-account')
      }
    },
  )

  it('blocks adding a hidden stale selection while refreshing or after a failed refresh', async () => {
    const id = await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Account',
      authMethod: 'api_key',
      credentials: { apiKey: 'key' },
    })
    const fetch = spyOn(providerModels, 'fetchProviderModels').mockResolvedValue([{ id: 'model' }])
    const { result } = renderHook(() => useAddProviderModels({ isOpen: true, onClose: saved }), {
      wrapper: createTestProvider(),
    })
    await settle()
    act(() => result.current.changeConnection(id))
    await settle()
    act(() => result.current.toggleModel('model'))
    expect(result.current.canSubmit).toBe(true)
    const refresh = Promise.withResolvers<never>()
    fetch.mockImplementationOnce(() => refresh.promise)
    act(() => result.current.refresh())
    await settle()
    expect(result.current.isLoadingCatalog).toBe(true)
    expect(result.current.canSubmit).toBe(false)
    refresh.reject(new Error('Network unavailable'))
    await settle()
    expect(result.current.catalogError).toBeTruthy()
    expect(result.current.canSubmit).toBe(false)
    act(() => result.current.submit())
    await settle()
    expect(await getAllModels(getDb())).toEqual([])
  })
})

describe('AddProviderModels with its state from outside', () => {
  afterEach(cleanup)

  const state: AddProviderModelsState = {
    connections: [{ id: 'org-1', name: 'Team Fireworks', provider: 'fireworks' }],
    connectionId: '',
    connection: undefined,
    isLoading: false,
    canLoad: false,
    manual: false,
    search: '',
    manualId: '',
    selected: [],
    visibleModels: [],
    existingIds: new Set(),
    modelsWithoutTools: [],
    isLoadingCatalog: false,
    catalogError: null,
    submitError: null,
    isPending: false,
    canSubmit: false,
    changeConnection: () => {},
    toggleModel: () => {},
    setSearch: () => {},
    setManual: () => {},
    setManualId: () => {},
    refresh: () => {},
    submit: () => {},
    onCancel: () => {},
  }

  it('links "Manage connections" where the caller says', async () => {
    render(
      <MemoryRouter>
        <AddProviderModels
          {...state}
          manageConnectionsTo="/admin/thunderbolt/connections"
          getProviderName={(provider) => `Org ${provider}`}
        />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'Manage connections' }).getAttribute('href')).toBe(
      '/admin/thunderbolt/connections',
    )
    fireEvent.click(screen.getByRole('combobox', { name: 'Connection' }))
    expect(await screen.findByRole('option', { name: /Team Fireworks/ })).toBeTruthy()
  })
})
