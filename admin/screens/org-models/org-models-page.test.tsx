/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { modelBackend, teamModel } from './org-model-fixtures'
import { OrgModelsPage } from './org-models-page'

const renderPage = (respond = modelBackend()) => {
  const harness = createAdminTestHarness(respond)
  render(<OrgModelsPage />, { wrapper: harness.wrapper })
  return harness
}

const writes = (requests: FakeRequest[]) => requests.filter(({ method }) => method !== 'GET')

describe('OrgModelsPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lists the org models under one Models heading, with their connection', async () => {
    renderPage()
    await flush()
    expect(screen.getAllByRole('heading', { name: 'Models', level: 1 })).toHaveLength(1)
    const row = screen.getByRole('button', { name: 'Open Team Llama' })
    expect(row).toBeInTheDocument()
    expect(screen.getByText('Team gateway')).toBeInTheDocument()
  })

  it('lists a built-in row beside the others, with no section of its own, and a row with no connection without a subtitle', async () => {
    const seeded = { ...teamModel, id: 'opus', name: 'Claude Opus', visibility: 'everyone' as const }
    const unbound = {
      ...teamModel,
      id: 'unbound',
      name: 'Unbound',
      providerConnectionId: null,
      connectionName: null,
      provider: null,
      connectionEnabled: false,
    }
    renderPage(modelBackend(undefined, { models: [teamModel, seeded, unbound] }))
    await flush()
    expect(screen.getByRole('button', { name: 'Open Claude Opus' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open Unbound' })).toBeInTheDocument()
    expect(screen.queryByText('Built-in models')).toBeNull()
    expect(screen.getByRole('switch', { name: 'Disable Claude Opus' })).toBeInTheDocument()
  })

  it('shows an error state with Try again when the models cannot load', async () => {
    const respond = modelBackend()
    renderPage((request) => {
      if (request.path === 'admin/org-models') {
        throw new TypeError('Failed to fetch')
      }
      return respond(request)
    })
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list")
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.queryByText('Built-in models')).toBeNull()
  })

  it('shows "Connection off" for a model whose connection is off', async () => {
    renderPage(modelBackend(undefined, { models: [{ ...teamModel, connectionEnabled: false }] }))
    await flush()
    expect(screen.getByText('Team gateway · Connection off')).toBeInTheDocument()
  })

  it('locks the switch of an off model on an off connection, and leaves an on one free to turn off', async () => {
    const off = { ...teamModel, connectionEnabled: false, enabled: false }
    const on = { ...teamModel, id: 'model-2', name: 'Still On', connectionEnabled: false }
    renderPage(modelBackend(undefined, { models: [off, on] }))
    await flush()
    const locked = screen.getByRole('switch', { name: 'Enable Team Llama' })
    expect(locked).toBeDisabled()
    expect(locked).toHaveAttribute('title', 'Turn the connection on to turn this model on')
    expect(screen.getByRole('switch', { name: 'Disable Still On' })).toBeEnabled()
  })

  it('shows no empty state before the first read, nor after a failed one', async () => {
    renderPage(modelBackend((request) => (request.path === 'admin/org-models' ? { status: 500, body: {} } : undefined)))
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()
    expect(screen.queryByText('No models yet')).toBeNull()
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
    expect(screen.queryByText('No models yet')).toBeNull()
  })

  it('shows its own empty state for an org with no models', async () => {
    renderPage(modelBackend(undefined, { models: [] }))
    await flush()
    expect(screen.getByText('No models yet')).toBeInTheDocument()
    expect(screen.queryByText("Add models on your organization's connections for every member.")).toBeNull()
    expect(screen.queryByPlaceholderText('Search models')).toBeNull()
    expect(screen.queryByRole('button', { name: 'New Model' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add Model' })).toBeInTheDocument()
  })

  it('finds a model by its model id', async () => {
    renderPage()
    await flush()
    fireEvent.change(screen.getAllByPlaceholderText('Search models')[0], { target: { value: 'llama-3' } })
    await flush()
    expect(screen.getByRole('button', { name: 'Open Team Llama' })).toBeInTheDocument()
    fireEvent.change(screen.getAllByPlaceholderText('Search models')[0], { target: { value: 'nothing' } })
    await flush()
    expect(screen.getByText('No matching models.')).toBeInTheDocument()
  })

  it('turns a model off with PATCH { enabled }', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Team Llama' }))
    await flush()
    expect(writes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/org-models/model-1', body: { enabled: false } },
    ])
  })

  it('removes a model after confirming', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Team Llama' }))
    await flush()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Remove Team Llama?')).toBeInTheDocument()
    expect(within(dialog).getByText('Members lose it on their next refresh.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await flush()
    expect(writes(harness.requests)).toMatchObject([{ method: 'DELETE', path: 'admin/org-models/model-1' }])
    expect(screen.queryByRole('button', { name: 'Open Team Llama' })).toBeNull()
  })

  it('tests a model on the server from its panel', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Team Llama' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Test model' }))
    await flush()
    expect(writes(harness.requests)).toMatchObject([
      { method: 'POST', path: 'admin/org-models/test', body: { providerConnectionId: 'conn-1', model: 'llama-3.3' } },
    ])
    expect(screen.getByText('Test successful!')).toBeInTheDocument()
  })

  it('adds models from the connection catalog', async () => {
    const harness = renderPage(modelBackend(undefined, { models: [] }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Connection' }))
    fireEvent.click(await screen.findByRole('option', { name: /Team gateway/ }))
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Models' }))
    fireEvent.click(await screen.findByRole('option', { name: /Qwen 3/ }))
    fireEvent.change(screen.getByLabelText('Input price'), { target: { value: '1.5' } })
    fireEvent.change(screen.getByLabelText('Output price'), { target: { value: '6' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add models' }))
    await flush()
    expect(writes(harness.requests)).toMatchObject([
      {
        method: 'POST',
        path: 'admin/org-models',
        body: {
          providerConnectionId: 'conn-1',
          models: [{ model: 'qwen-3', name: 'Qwen 3', imageSupport: 'supported', prices: { input: 1.5, output: 6 } }],
        },
      },
    ])
    expect(screen.getByRole('button', { name: 'Open Qwen 3' })).toBeInTheDocument()
  })

  it('keeps a mistyped model price as typed and refuses it, rather than reading 1,5 as 15', async () => {
    const harness = renderPage(modelBackend(undefined, { models: [] }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Connection' }))
    fireEvent.click(await screen.findByRole('option', { name: /Team gateway/ }))
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Models' }))
    fireEvent.click(await screen.findByRole('option', { name: /Qwen 3/ }))
    fireEvent.change(screen.getByLabelText('Input price'), { target: { value: '1,5' } })
    fireEvent.change(screen.getByLabelText('Output price'), { target: { value: '6' } })

    expect(screen.getByLabelText('Input price')).toHaveValue('1,5')
    expect(screen.getByRole('alert')).toHaveTextContent('Enter input and output prices')
    expect(screen.getByRole('button', { name: 'Add models' })).toBeDisabled()
    expect(writes(harness.requests)).toEqual([])
  })

  it('explains a malformed price while editing a model and clears the error after correction', async () => {
    renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Team Llama' }))
    await flush()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    const input = screen.getByLabelText('Input price')
    fireEvent.change(input, { target: { value: '1,5' } })
    fireEvent.change(screen.getByLabelText('Output price'), { target: { value: '6' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Enter input and output prices')
    expect(input).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    fireEvent.change(input, { target: { value: '1.5' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('turns "Allow personal models" off', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }))
    const toggle = await screen.findByRole('switch', { name: 'Allow personal models' })
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    await flush()
    expect(writes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/policies', body: { personal_models_allowed: false } },
    ])
    expect(screen.getByRole('switch', { name: 'Allow personal models' })).not.toBeChecked()
  })
})
