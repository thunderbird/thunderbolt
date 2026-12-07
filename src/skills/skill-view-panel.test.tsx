/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSkill, getSkillByName } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { createTestProvider } from '@/test-utils/test-provider'
import { waitForElement } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { SkillViewPanel } from './skill-view-panel'
import { useLibrarySkills } from './use-skills'

const flush = () => act(async () => void (await getClock().runAllAsync()))

const seed = (name: string, instruction = 'Write the notes.') =>
  createSkill(getDb(), { name, label: 'Notes', description: 'When asked for notes', instruction })

const renderPanel = async (skillName = 'notes') => {
  const onClose = mock(() => {})
  render(<SkillViewPanel skillName={skillName} onClose={onClose} />, { wrapper: createTestProvider() })
  await waitForElement(() => document.getElementById('skill-label'))
  return onClose
}

describe('SkillViewPanel', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  afterEach(async () => {
    cleanup()
    await resetTestDatabase()
  })

  it('shows the skill read-only with Cancel, Edit and Delete', async () => {
    await seed('notes')
    await renderPanel()

    expect(screen.getByLabelText('Name')).toHaveValue('Notes')
    expect(screen.getByLabelText('Name')).toHaveAttribute('readonly')
    expect(screen.getByLabelText('Instructions')).toHaveValue('Write the notes.')
    for (const name of ['Cancel', 'Edit', 'Delete']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
  })

  it('closes on Cancel', async () => {
    await seed('notes')
    const onClose = await renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('saves an edit and goes back to the read-only view', async () => {
    await seed('notes')
    await renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Write short notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('Write short notes.')
    expect(await waitForElement(() => screen.queryByRole('button', { name: 'Edit' }))).toBeInTheDocument()
  })

  it('asks before the header close drops unsaved edits, and closes once confirmed', async () => {
    await seed('notes')
    const onClose = await renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Write short notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    await flush()

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Leave without saving?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await flush()

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows a change saved elsewhere while it is open, so Delete never acts on unseen text', async () => {
    const skill = await seed('notes')
    // Another chat editing the same skill: a separate writer sharing the library query.
    const ElsewhereEdit = () => {
      const { updateSkill } = useLibrarySkills()
      return (
        <button onClick={() => updateSkill({ id: skill.id, patch: { instruction: 'Changed elsewhere.' } })}>
          edit elsewhere
        </button>
      )
    }
    render(
      <>
        <ElsewhereEdit />
        <SkillViewPanel skillName="notes" onClose={() => {}} />
      </>,
      { wrapper: createTestProvider() },
    )
    await waitForElement(() => document.getElementById('skill-label'))

    fireEvent.click(screen.getByRole('button', { name: 'edit elsewhere' }))

    expect(await waitForElement(() => screen.queryByDisplayValue('Changed elsewhere.'))).toBeInTheDocument()
  })

  it('deletes only after the Settings delete question is confirmed', async () => {
    await seed('notes')
    const onClose = await renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()
    expect(screen.getByRole('alertdialog', { name: 'Delete Notes?' })).toBeInTheDocument()
    expect(await getSkillByName(getDb(), 'notes')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Delete skill' }))
    await flush()

    expect(await getSkillByName(getDb(), 'notes')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('warns about the skills that mention it before deleting', async () => {
    await seed('notes')
    await createSkill(getDb(), { name: 'caller', label: 'Caller', description: 'd', instruction: 'Use /notes first.' })
    await renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()

    expect(screen.getByText(/One skill references this/)).toBeInTheDocument()
  })

  it('says so when the skill has left the library', async () => {
    render(<SkillViewPanel skillName="gone" onClose={() => {}} />, { wrapper: createTestProvider() })

    expect(
      await waitForElement(() => screen.queryByText('This skill is no longer in your library.')),
    ).toBeInTheDocument()
  })
})
