/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { finishDetailPanelClose } from '@/test-utils/detail-panel'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { notes, skillBackend } from './org-skill-fixtures'
import { OrgSkillsPage } from './org-skills-page'

const renderPage = (respond: Parameters<typeof createAdminTestHarness>[0] = skillBackend()) => {
  const harness = createAdminTestHarness(respond)
  render(<OrgSkillsPage />, { wrapper: harness.wrapper })
  return harness
}

const writes = (requests: FakeRequest[]) => requests.filter(({ method }) => method !== 'GET')

const fillCreateForm = () => {
  fireEvent.click(screen.getAllByRole('button', { name: 'New Skill' })[0])
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Standup' } })
  fireEvent.change(screen.getByPlaceholderText('When to use this skill…'), {
    target: { value: 'Summarize a standup.' },
  })
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'List blockers first.' } })
}

describe('OrgSkillsPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('shows an error state with Try again when the skills cannot load', async () => {
    renderPage(() => {
      throw new TypeError('Failed to fetch')
    })
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list")
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('lists the skills under one Skills heading, with no intro line', async () => {
    renderPage()
    await flush()

    expect(screen.getAllByRole('heading', { name: 'Skills', level: 1 })).toHaveLength(1)
    expect(screen.queryByText("Skills for your organization's Thunderbolt agent.")).toBeNull()
    expect(screen.getByRole('button', { name: 'Open Release notes' })).toBeInTheDocument()
  })

  it('shows neither empty state before the first read, nor after a failed one', async () => {
    renderPage(skillBackend((request) => (request.method === 'GET' ? { status: 500, body: {} } : undefined)))
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()
    expect(screen.queryByText('No skills yet')).toBeNull()

    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
    expect(screen.queryByText('No skills yet')).toBeNull()
    expect(screen.queryByText('No matching skills.')).toBeNull()
  })

  it('creates a skill from the form and lists it', async () => {
    const harness = renderPage()
    await flush()
    fillCreateForm()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(writes(harness.requests)).toMatchObject([
      {
        method: 'POST',
        path: 'admin/org-skills',
        body: {
          name: 'standup',
          label: 'Standup',
          description: 'Summarize a standup.',
          instruction: 'List blockers first.',
        },
      },
    ])
    expect(screen.getByRole('button', { name: 'Open Standup' })).toBeInTheDocument()
    finishDetailPanelClose()
    expect(screen.queryByLabelText('Name')).toBeNull()
  })

  it('leaves Save off and sends nothing for an edit the form trims away', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    fireEvent.change(screen.getByPlaceholderText('When to use this skill…'), {
      target: { value: `${notes.description}  ` },
    })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(writes(harness.requests)).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('caps each field at the length the server accepts', async () => {
    renderPage()
    await flush()
    fireEvent.click(screen.getAllByRole('button', { name: 'New Skill' })[0])

    expect(screen.getByLabelText('Name')).toHaveAttribute('maxLength', '100')
    expect(screen.getByLabelText('Slug')).toHaveAttribute('maxLength', '64')
    expect(screen.getByPlaceholderText('When to use this skill…')).toHaveAttribute('maxLength', '1000')
    expect(screen.getByLabelText('Instructions')).toHaveAttribute('maxLength', '20000')
  })

  it('saves only the fields an edit changed', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    fireEvent.change(screen.getByPlaceholderText('When to use this skill…'), { target: { value: 'Draft the notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(writes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/org-skills/skill-1', body: { description: 'Draft the notes.' } },
    ])
  })

  it("keeps a later form open when an earlier skill's save finishes after the switch", async () => {
    let release: (reply: FakeReply) => void = () => {}
    const held = new Promise<FakeReply>((resolve) => {
      release = resolve
    })
    const backend = skillBackend()
    renderPage((request) => (request.method === 'PATCH' ? held : backend(request)))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    fireEvent.change(screen.getByPlaceholderText('When to use this skill…'), { target: { value: 'Draft the notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'New Skill' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await flush()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Standup' } })

    release({ body: { ...notes, description: 'Draft the notes.' } })
    await flush()

    expect(screen.getByLabelText('Name')).toHaveValue('Standup')
  })

  it("keeps another admin's edit that lands while the form is open", async () => {
    let label = notes.label
    const harness = renderPage((request: FakeRequest): FakeReply => {
      if (request.method === 'GET') {
        return { body: { items: [{ ...notes, label }] } }
      }
      return { body: { ...notes, label, ...(request.body as object) } }
    })
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    label = 'Renamed elsewhere'
    await harness.queryClient.invalidateQueries()
    await flush()
    expect(screen.getByRole('button', { name: 'Open Renamed elsewhere' })).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('When to use this skill…'), { target: { value: 'Draft the notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(writes(harness.requests)).toMatchObject([{ method: 'PATCH', body: { description: 'Draft the notes.' } }])
    expect(writes(harness.requests)[0].body).not.toHaveProperty('label')
  })

  it.each([
    ['ORG_SKILL_NAME_TAKEN', 'A skill with this name already exists.'],
    ['ORG_SKILL_NAME_RESERVED', 'A built-in skill already uses this slug or name. Choose another one.'],
  ])('shows a %s refusal under the slug and keeps the form', async (code, message) => {
    renderPage(skillBackend((request) => (request.method === 'POST' ? { status: 409, body: { code } } : undefined)))
    await flush()
    fillCreateForm()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(screen.getByText(message)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'standup-notes' } })
    expect(screen.queryByText(message)).toBeNull()
  })

  it('shows a reserved name beside Save, leaving the slug field free', async () => {
    renderPage(
      skillBackend((request) =>
        request.method === 'POST'
          ? { status: 409, body: { code: 'ORG_SKILL_NAME_RESERVED', field: 'label' } }
          : undefined,
      ),
    )
    await flush()
    fillCreateForm()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('A built-in skill already uses this slug or name.')
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  it('shows any other failure beside Save', async () => {
    renderPage(skillBackend((request) => (request.method === 'POST' ? { status: 500, body: {} } : undefined)))
    await flush()
    fillCreateForm()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
  })

  it('turns a skill off from its switch', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Release notes' }))
    await flush()

    expect(writes(harness.requests)).toMatchObject([
      { method: 'PATCH', path: 'admin/org-skills/skill-1', body: { enabled: false } },
    ])
    expect(screen.getByRole('switch', { name: 'Enable Release notes' })).not.toBeChecked()
    expect(screen.getByText('Disabled')).toBeInTheDocument()
  })

  it('rolls a switch back when its change fails, and says why', async () => {
    renderPage(skillBackend((request) => (request.method === 'PATCH' ? { status: 500, body: {} } : undefined)))
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Release notes' }))
    await flush()

    expect(screen.getByRole('switch', { name: 'Disable Release notes' })).toBeChecked()
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
  })

  /** A backend where another admin has already removed the skill: each write gets a 404, and reads list nothing. */
  const removedElsewhere = () => {
    let gone = false
    return (request: FakeRequest): FakeReply => {
      if (request.method === 'GET') {
        return { body: { items: gone ? [] : [notes] } }
      }
      gone = true
      return { status: 404, body: { code: 'ORG_SKILL_NOT_FOUND' } }
    }
  }

  it('drops a skill another admin removed when its switch fails', async () => {
    renderPage(removedElsewhere())
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Release notes' }))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('This skill no longer exists.')
    expect(screen.queryByRole('button', { name: 'Open Release notes' })).toBeNull()
  })

  it('closes the editor of a skill another admin removed, says so, and leaves nothing to discard', async () => {
    renderPage(removedElsewhere())
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    fireEvent.change(screen.getByPlaceholderText('When to use this skill…'), { target: { value: 'Draft it.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('This skill no longer exists.')
    finishDetailPanelClose()
    expect(screen.queryByPlaceholderText('When to use this skill…')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create your first skill' }))
    await flush()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByLabelText('Name')).toBeInTheDocument()
  })

  it('closes the remove confirm for a skill another admin removed first', async () => {
    renderPage(removedElsewhere())
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove skill' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove skill' }))
    await flush()

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByText('No skills yet')).toBeInTheDocument()
  })

  it('removes a skill from its panel after a confirm', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }))
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove skill' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Remove Release notes?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove skill' }))
    await flush()

    expect(writes(harness.requests)).toMatchObject([{ method: 'DELETE', path: 'admin/org-skills/skill-1' }])
    expect(screen.getByText('No skills yet')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open Release notes' })).toBeNull()
  })
})
