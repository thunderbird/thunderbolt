/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSkill, getSkillByName } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { defaultSkillWeather } from '@/defaults/skills'
import { skillsTable } from '@/db/tables'
import { useLibrarySkills } from '@/skills/use-skills'
import { createTestProvider } from '@/test-utils/test-provider'
import { waitForElement } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { SkillDetailPanel } from './skill-detail-panel'

const flush = () => act(async () => void (await getClock().runAllAsync()))

const seed = (name: string, instruction = 'Write the notes.') =>
  createSkill(getDb(), { name, label: 'Notes', description: 'When asked for notes', instruction })

const renderPanel = async (skillName = 'notes') => {
  const onClose = mock(() => {})
  render(<SkillDetailPanel open skillName={skillName} onClose={onClose} onCloseComplete={() => {}} />, {
    wrapper: createTestProvider(),
  })
  await waitForElement(() => screen.queryByText('When asked for notes'))
  return onClose
}

const openMenuItem = async (name: string) => {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0 })
  fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name })))
  await flush()
}

describe('SkillDetailPanel', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  // Before, not after: `setupTestDatabase` seeds the defaults, and each test expects an empty library.
  beforeEach(async () => {
    await resetTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  it('shows the skill read-only, as the Skills screen does, and closes with the X', async () => {
    await seed('notes')
    const onClose = await renderPanel()

    expect(screen.getByRole('heading', { name: 'Notes' })).toBeInTheDocument()
    expect(screen.getByText('Write the notes.')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('edits from the menu, saves, and goes back to the read-only view', async () => {
    await seed('notes')
    await renderPanel()

    await openMenuItem('Edit')
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Write short notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('Write short notes.')
    expect(await waitForElement(() => screen.queryByText('Write short notes.'))).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('keeps showing the skill after a rename saved here', async () => {
    await seed('notes')
    await renderPanel()

    await openMenuItem('Edit')
    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'memo' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(await getSkillByName(getDb(), 'memo')).not.toBeNull()
    expect(await waitForElement(() => screen.queryByText('Write the notes.'))).toBeInTheDocument()
  })

  it('reports unsaved edits while editing, and clears the report once saved', async () => {
    await seed('notes')
    const onDirtyChange = mock((_dirty: boolean) => {})
    render(
      <SkillDetailPanel
        open
        skillName="notes"
        onClose={() => {}}
        onCloseComplete={() => {}}
        onDirtyChange={onDirtyChange}
      />,
      { wrapper: createTestProvider() },
    )
    await waitForElement(() => screen.queryByText('When asked for notes'))

    await openMenuItem('Edit')
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Write short notes.' } })
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })

  it('asks before the X drops unsaved edits, and closes once confirmed', async () => {
    await seed('notes')
    const onClose = await renderPanel()

    await openMenuItem('Edit')
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Write short notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    await flush()

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Leave without saving?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await flush()

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('deletes from the menu only after the Settings warning is confirmed', async () => {
    await seed('notes')
    await createSkill(getDb(), { name: 'caller', label: 'Caller', description: 'd', instruction: 'Use /notes first.' })
    const onClose = await renderPanel()

    await openMenuItem('Delete')
    expect(screen.getByText(/One skill references this/)).toBeInTheDocument()
    expect(await getSkillByName(getDb(), 'notes')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Delete skill' }))
    await flush()

    expect(await getSkillByName(getDb(), 'notes')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows a change saved elsewhere while it is open', async () => {
    const skill = await seed('notes')
    const ElsewhereEdit = () => {
      const { updateSkill: update } = useLibrarySkills()
      return (
        <button onClick={() => update({ id: skill.id, patch: { instruction: 'Changed elsewhere.' } })}>
          edit elsewhere
        </button>
      )
    }
    render(
      <>
        <ElsewhereEdit />
        <SkillDetailPanel open skillName="notes" onClose={() => {}} onCloseComplete={() => {}} />
      </>,
      { wrapper: createTestProvider() },
    )
    await waitForElement(() => screen.queryByText('Write the notes.'))

    fireEvent.click(screen.getByRole('button', { name: 'edit elsewhere' }))

    expect(await waitForElement(() => screen.queryByText('Changed elsewhere.'))).toBeInTheDocument()
  })

  it('saves only what was changed here, keeping a change saved elsewhere during the edit', async () => {
    const skill = await seed('notes')
    const ElsewhereEdit = () => {
      const { updateSkill: update } = useLibrarySkills()
      return (
        <button onClick={() => update({ id: skill.id, patch: { instruction: 'Changed elsewhere.' } })}>
          edit elsewhere
        </button>
      )
    }
    render(
      <>
        <ElsewhereEdit />
        <SkillDetailPanel open skillName="notes" onClose={() => {}} onCloseComplete={() => {}} />
      </>,
      { wrapper: createTestProvider() },
    )
    await waitForElement(() => screen.queryByText('Write the notes.'))

    await openMenuItem('Edit')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Meeting Notes' } })
    fireEvent.click(screen.getByRole('button', { name: 'edit elsewhere' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    const saved = await getSkillByName(getDb(), 'notes')
    expect(saved?.label).toBe('Meeting Notes')
    expect(saved?.instruction).toBe('Changed elsewhere.')
  })

  it('shows the skill the opener names by id, not another row with the same slug', async () => {
    // Slugs are not unique in the table, and a cached row can still hold a slug the agent has just renamed away.
    await getDb()
      .insert(skillsTable)
      .values([
        { id: 'old-notes', name: 'notes', label: 'Old', description: 'Old notes', instruction: 'Old.', enabled: 1 },
        {
          id: 'new-notes',
          name: 'notes',
          label: 'New',
          description: 'When asked for notes',
          instruction: 'New.',
          enabled: 1,
        },
      ])
    render(
      <SkillDetailPanel open skillName="notes" skillId="new-notes" onClose={() => {}} onCloseComplete={() => {}} />,
      {
        wrapper: createTestProvider(),
      },
    )

    expect(await waitForElement(() => screen.queryByText('New.'))).toBeInTheDocument()
    expect(screen.queryByText('Old.')).toBeNull()
  })

  it('offers no Edit or Delete for a built-in skill', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)
    render(<SkillDetailPanel open skillName="weather" onClose={() => {}} onCloseComplete={() => {}} />, {
      wrapper: createTestProvider(),
    })

    expect(await waitForElement(() => screen.queryByText('Built-in skill · Read-only'))).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
  })

  it('says so when the skill is not in the library', async () => {
    render(<SkillDetailPanel open skillName="gone" onClose={() => {}} onCloseComplete={() => {}} />, {
      wrapper: createTestProvider(),
    })

    expect(
      await waitForElement(() => screen.queryByText('This skill is no longer in your library.')),
    ).toBeInTheDocument()
  })
})
