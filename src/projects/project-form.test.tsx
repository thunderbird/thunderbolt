/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { ReactElement } from 'react'
import { createAgent } from '@/dal/agents'
import { builtInAgent } from '@/defaults/agents'
import { createModel, getModel } from '@/dal/models'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { http } from '@/lib/http'
import { createMockModel } from '@/test-utils/chat-store-mocks'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { ProjectForm, type ProjectFormValues } from './project-form'

const render = (ui: ReactElement) => renderWithReactivity(ui, { tables: ['models', 'agents', 'settings'] })

const model = createMockModel({ id: 'project-model', name: 'Project Model', provider: 'tinfoil', model: 'glm-5-3' })
const customAgentId = 'project-custom-agent'
let catalogRequest: ReturnType<typeof spyOn<typeof http, 'get'>>

beforeAll(setupTestDatabase)
beforeEach(async () => {
  catalogRequest = spyOn(http, 'get').mockImplementation(() => {
    const response = new Response(
      JSON.stringify({ data: [{ id: 'glm-5-3', reasoning: true, supported_efforts: ['low', 'high', 'max'] }] }),
    )
    return Object.assign(Promise.resolve(response), {
      json: <T,>() => response.clone().json() as Promise<T>,
      text: () => response.clone().text(),
    })
  })
  await resetTestDatabase()
  await createModel(getDb(), model)
  await createAgent(getDb(), {
    id: customAgentId,
    name: 'Custom Agent',
    type: 'remote-acp',
    transport: 'websocket',
    url: 'wss://custom.example/ws',
    userId: null,
  })
})
afterEach(() => {
  cleanup()
  catalogRequest.mockRestore()
})
afterAll(teardownTestDatabase)

const values: ProjectFormValues = {
  icon: '📊',
  name: 'Q3 Planning',
  description: 'Quarterly work',
  instructions: 'Reply in bullet points.',
  agentId: null,
  modelId: null,
  reasoningEffort: null,
}

const renderForm = (
  onSubmit = mock(async (_values: ProjectFormValues) => {}),
  initialValues: ProjectFormValues = values,
) => {
  const onCancel = mock(() => {})
  render(<ProjectForm initialValues={initialValues} onCancel={onCancel} onSubmit={onSubmit} />)
  return { onSubmit, onCancel }
}

describe('ProjectForm in edit mode', () => {
  it('starts from the project’s current values', () => {
    renderForm()
    expect(screen.getByLabelText('Name')).toHaveValue('Q3 Planning')
    expect(screen.getByLabelText('Description (optional)')).toHaveValue('Quarterly work')
    expect(screen.getByLabelText('Instructions')).toHaveValue('Reply in bullet points.')
  })

  it('submits the edited values', async () => {
    const { onSubmit } = renderForm()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Q4 Planning' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    // Flush the submit's microtasks rather than polling: this project's
    // testing-library config disables fake-timer waiting, so `waitFor` throws.
    await act(async () => {})
    expect(onSubmit).toHaveBeenCalled()
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: 'Q4 Planning', icon: '📊' })
  })

  it('labels its action Save changes, not Create', () => {
    renderForm()
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument()
  })

  it('refuses to save a project with no name', () => {
    renderForm()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  })

  it('shows a failed save instead of dropping it', async () => {
    // React does not await this handler, so an uncaught rejection would leave the
    // user believing the edit was saved.
    const failing = mock(async () => {
      throw new Error('Project name is required.')
    })
    renderForm(failing)
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await act(async () => {})
    expect(screen.getByRole('alert')).toHaveTextContent('Project name is required.')
  })

  it('cancels without submitting', () => {
    const { onSubmit, onCancel } = renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

it('reserves a save before render and ignores completion after dismissal', async () => {
  const pending = Promise.withResolvers<void>()
  const onSubmit = mock(() => pending.promise)
  const onSuccess = mock(() => {})
  const { unmount } = render(
    <ProjectForm initialValues={values} onCancel={() => {}} onSubmit={onSubmit} onSuccess={onSuccess} />,
  )
  const save = screen.getByRole('button', { name: 'Save changes' })
  act(() => {
    fireEvent.click(save)
    fireEvent.click(save)
  })
  expect(onSubmit).toHaveBeenCalledTimes(1)
  unmount()
  await act(async () => {
    pending.resolve()
    await pending.promise
  })
  expect(onSuccess).not.toHaveBeenCalled()
})

describe('ProjectForm new-chat defaults', () => {
  const builtInId = builtInAgent.id
  const withDefaults: ProjectFormValues = {
    ...values,
    agentId: builtInId,
    modelId: model.id,
    reasoningEffort: 'high',
  }
  const submit = async (onSubmit: ReturnType<typeof mock>) => {
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await act(async () => {})
    return onSubmit.mock.calls[0][0] as ProjectFormValues
  }
  /** The trigger renders before the models query lands; wait for its label. */
  const modelTrigger = (label: string) =>
    waitForElement(() => {
      const trigger = screen.queryByTestId('model-selector-trigger')
      return trigger?.textContent?.includes(label) ? trigger : null
    })
  const pick = async (trigger: HTMLElement, label: string) => {
    await act(async () => {
      fireEvent.click(trigger)
    })
    await act(async () => {
      fireEvent.click(await waitForElement(() => screen.queryAllByText(label).at(-1) ?? null))
    })
  }

  it('shows model and effort for the built-in agent and submits all three values', async () => {
    const onSubmit = mock(async (_values: ProjectFormValues) => {})
    renderForm(onSubmit, withDefaults)

    expect(screen.getByTestId('agent-selector-trigger')).toHaveTextContent('Thunderbolt')
    expect(await modelTrigger('Project Model')).toBeInTheDocument()
    expect(await waitForElement(() => screen.getByRole('slider', { name: 'Reasoning effort' }))).toHaveAttribute(
      'aria-valuetext',
      'High',
    )

    expect(await submit(onSubmit)).toMatchObject({ agentId: builtInId, modelId: model.id, reasoningEffort: 'high' })
    // The picker is controlled: saving the form writes no model row.
    expect((await getModel(getDb(), model.id))?.reasoningEffort).toBeNull()
  })

  it('renders no effort control while the built-in agent has no model', async () => {
    renderForm(undefined, { ...values, agentId: builtInId })

    expect(await waitForElement(() => screen.queryByTestId('model-selector-trigger'))).toHaveTextContent('Select model')
    expect(screen.queryByRole('slider')).toBeNull()
  })

  it('hides and clears model and effort when an external agent is picked', async () => {
    const onSubmit = mock(async (_values: ProjectFormValues) => {})
    renderForm(onSubmit, withDefaults)

    await pick(screen.getByTestId('agent-selector-trigger'), 'Custom Agent')

    expect(screen.queryByTestId('model-selector-trigger')).toBeNull()
    expect(screen.queryByRole('slider')).toBeNull()
    expect(await submit(onSubmit)).toMatchObject({ agentId: customAgentId, modelId: null, reasoningEffort: null })
  })

  it('clears all three when "No default" is picked', async () => {
    const onSubmit = mock(async (_values: ProjectFormValues) => {})
    renderForm(onSubmit, withDefaults)

    await pick(screen.getByTestId('agent-selector-trigger'), 'No default')

    expect(screen.getByTestId('agent-selector-trigger')).toHaveTextContent('No default')
    expect(await submit(onSubmit)).toMatchObject({ agentId: null, modelId: null, reasoningEffort: null })
  })

  it('clears the effort when the model changes', async () => {
    await createModel(getDb(), { ...model, id: 'other-model', name: 'Other Model' })
    const onSubmit = mock(async (_values: ProjectFormValues) => {})
    renderForm(onSubmit, withDefaults)

    await pick(await modelTrigger('Project Model'), 'Other Model')

    expect(await submit(onSubmit)).toMatchObject({ modelId: 'other-model', reasoningEffort: null })
  })

  it('keeps the effort when the same model is picked again', async () => {
    const onSubmit = mock(async (_values: ProjectFormValues) => {})
    renderForm(onSubmit, withDefaults)

    await pick(await modelTrigger('Project Model'), 'Project Model')

    expect(await submit(onSubmit)).toMatchObject({ modelId: model.id, reasoningEffort: 'high' })
  })

  it('submits the effort the user picks', async () => {
    const onSubmit = mock(async (_values: ProjectFormValues) => {})
    renderForm(onSubmit, withDefaults)

    const slider = await waitForElement(() => screen.getByRole('slider', { name: 'Reasoning effort' }))
    await act(async () => {
      fireEvent.change(slider, { target: { value: '0' } })
      fireEvent.pointerUp(slider)
    })

    expect(await submit(onSubmit)).toMatchObject({ modelId: model.id, reasoningEffort: 'low' })
  })
})
