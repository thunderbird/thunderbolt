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
    const harness = renderPage(
      modelBackend(undefined, { models: [teamModel, { ...teamModel, id: 'model-2', name: 'Other' }] }),
    )
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Other' }))
    await flush()
    expect(writes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/org-models/model-2', body: { enabled: false } },
    ])
  })

  it('removes a model after confirming', async () => {
    const harness = renderPage(
      modelBackend(undefined, { models: [{ ...teamModel, id: 'model-2', name: 'Other' }, teamModel] }),
    )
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

  describe('default model', () => {
    const flash = { ...teamModel, id: 'flash', name: 'Flash', visibility: 'everyone' as const }
    const opus = { ...teamModel, id: 'opus', name: 'Opus', visibility: 'everyone' as const }
    const openMore = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: `Open ${name}` }))
      await flush()
      fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    }

    it('badges the default row only', async () => {
      renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      const badges = screen.getAllByText('Default')
      expect(badges).toHaveLength(1)
      expect(within(screen.getByRole('button', { name: 'Open Flash' })).getByText('Default')).toBeInTheDocument()
    })

    it('sets a model as the default with PATCH { default_model_id }', async () => {
      const harness = renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      await openMore('Opus')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Set as default' }))
      await flush()
      expect(writes(harness.requests)).toMatchObject([
        { method: 'PATCH', path: 'admin/policies', body: { default_model_id: 'opus' } },
      ])
      expect(within(screen.getByRole('button', { name: 'Open Opus' })).getByText('Default')).toBeInTheDocument()
    })

    it('keeps a failed Set as default visible when another model is switched meanwhile', async () => {
      renderPage(
        modelBackend((request) => (request.path === 'admin/policies' ? { status: 500, body: {} } : undefined), {
          models: [flash, opus],
        }),
      )
      await flush()
      await openMore('Opus')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Set as default' }))
      fireEvent.click(screen.getByRole('switch', { name: 'Disable Opus' }))
      await flush()
      expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
    })

    it('offers Set as default on the unpicked default, none on the stored pick, and a disabled one on an off model', async () => {
      const off = { ...opus, enabled: false }
      renderPage(modelBackend(undefined, { models: [flash, off] }))
      await flush()
      await openMore('Flash')
      expect(await screen.findByRole('menuitem', { name: 'Set as default' })).not.toHaveAttribute('aria-disabled')
      fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }))
      await flush()
      fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
      await screen.findByRole('menuitem', { name: 'Edit' })
      expect(screen.queryByRole('menuitem', { name: 'Set as default' })).toBeNull()
      cleanup()
      renderPage(modelBackend(undefined, { models: [flash, off] }))
      await flush()
      await openMore('Opus')
      expect(await screen.findByRole('menuitem', { name: 'Set as default' })).toHaveAttribute('aria-disabled', 'true')
    })

    it('confirms before turning off the default, naming the fallback, and sends nothing on Cancel', async () => {
      const harness = renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      fireEvent.click(screen.getByRole('switch', { name: 'Disable Flash' }))
      const dialog = await screen.findByRole('alertdialog')
      expect(within(dialog).getByText('Turn off Flash?')).toBeInTheDocument()
      expect(within(dialog).getByText('Opus becomes the default model for members.')).toBeInTheDocument()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await flush()
      expect(writes(harness.requests)).toEqual([])
    })

    it('turns the default off on Confirm', async () => {
      const harness = renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      fireEvent.click(screen.getByRole('switch', { name: 'Disable Flash' }))
      const dialog = await screen.findByRole('alertdialog')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }))
      await flush()
      expect(writes(harness.requests)).toMatchObject([
        { method: 'PATCH', path: 'admin/org-models/flash', body: { enabled: false } },
      ])
    })

    it('says members have no model when turning off the last one', async () => {
      renderPage(modelBackend(undefined, { models: [flash] }))
      await flush()
      fireEvent.click(screen.getByRole('switch', { name: 'Disable Flash' }))
      const dialog = await screen.findByRole('alertdialog')
      expect(within(dialog).getByText('Members will have no model to use.')).toBeInTheDocument()
    })

    it('turns a model that is not the default off directly', async () => {
      const harness = renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      fireEvent.click(screen.getByRole('switch', { name: 'Disable Opus' }))
      await flush()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(writes(harness.requests)).toMatchObject([
        { method: 'PATCH', path: 'admin/org-models/opus', body: { enabled: false } },
      ])
    })

    it('adds the replacement to the remove dialog of the default, and the no-model sentence with none', async () => {
      renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      await openMore('Flash')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
      let dialog = await screen.findByRole('alertdialog')
      expect(dialog).toHaveTextContent(
        'Members lose it on their next refresh. Opus becomes the default model for members.',
      )
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await flush()
      cleanup()
      renderPage(modelBackend(undefined, { models: [flash] }))
      await flush()
      await openMore('Flash')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
      dialog = await screen.findByRole('alertdialog')
      expect(dialog).toHaveTextContent('Members lose it on their next refresh. Members will have no model to use.')
    })

    it('leaves the remove dialog of a non-default model unchanged', async () => {
      renderPage(modelBackend(undefined, { models: [flash, opus] }))
      await flush()
      await openMore('Opus')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
      const dialog = await screen.findByRole('alertdialog')
      expect(dialog).not.toHaveTextContent('becomes the default')
    })

    it('notes a members-only default for signed-out visitors, and no other', async () => {
      const members = { ...flash, visibility: 'members' as const }
      renderPage(modelBackend(undefined, { models: [members, opus] }))
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Open Flash' }))
      await flush()
      expect(screen.getByText('Signed-out visitors get a different default model.')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Open Opus' }))
      await flush()
      expect(screen.getByRole('heading', { name: 'Opus' })).toBeInTheDocument()
      expect(screen.queryByText('Signed-out visitors get a different default model.')).toBeNull()
    })
  })
})
