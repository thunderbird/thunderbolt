/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import type { PendingSkillChange, SkillChange, SkillChangeOutcome, SkillChangeValues } from './skill-change'
import { getClock } from '@/testing-library'
import { approvalArmDelayMs, SkillChangePanel } from './skill-change-panel'

/** Let the form's async submit and slug check finish. */
const flush = () => act(async () => void (await getClock().runAllAsync()))

afterEach(cleanup)

const content = { label: 'Notes', description: 'When asked for notes', instruction: 'Write the notes.' }

type Decision = { outcome: SkillChangeOutcome; values?: SkillChangeValues }

const renderChange = (change: SkillChange, validate?: PendingSkillChange['validate']) => {
  const decisions: Decision[] = []
  const pending: PendingSkillChange = {
    id: 'test',
    change,
    decide: (outcome, values) => decisions.push({ outcome, values }),
    validate,
  }
  render(<SkillChangePanel pending={pending} onClose={() => {}} />)
  // Past the delay before a newly shown proposal takes a click; the delay itself has its own test.
  act(() => void getClock().tick(approvalArmDelayMs))
  return decisions
}

describe('SkillChangePanel content', () => {
  it('opens a create as the same editable form Settings uses, filled with the proposal', () => {
    renderChange({ kind: 'create', name: 'notes', ...content })

    expect(screen.getByLabelText('Name')).toHaveValue('Notes')
    expect(screen.getByLabelText('Slug')).toHaveValue('notes')
    expect(document.getElementById('skill-description')).toHaveValue('When asked for notes')
    expect(screen.getByLabelText('Instructions')).toHaveValue('Write the notes.')
  })

  it('shows an update as the read-only form, with a diff in place of each changed field only', () => {
    renderChange({
      kind: 'update',
      name: 'notes',
      dependents: [],
      before: content,
      after: { ...content, instruction: 'Write the long notes.' },
    })

    const diffs = screen.getAllByTestId('skill-field-diff')
    expect(diffs).toHaveLength(1)
    expect(diffs[0]).toHaveAccessibleName('Instructions')
    expect(diffs[0]!.querySelector('.bg-green-500\\/20')?.textContent?.trim()).toBe('long')
    expect(diffs[0]!.querySelector('.line-through')).toBeNull()
    // Unchanged fields are the form's own read-only inputs.
    expect(screen.getByLabelText('Name')).toHaveValue('Notes')
    expect(screen.getByLabelText('Name')).toHaveAttribute('readonly')
    expect(document.getElementById('skill-instruction')).toBeNull()
  })

  it('shows a rename as a diff in the slug field and lists the skills that still mention the old slug', () => {
    renderChange({
      kind: 'update',
      name: 'old-name',
      rename: { to: 'new-name' },
      dependents: ['caller', 'other'],
      before: content,
      after: content,
    })

    const diff = screen.getByTestId('skill-field-diff')
    expect(diff).toHaveAccessibleName('Slug')
    expect(diff.querySelector('.line-through')?.textContent).toContain('old')
    expect(screen.getByText(/\/caller, \/other/)).toBeInTheDocument()
  })

  it('warns about the skills that mention the slug once the user changes it after Edit', () => {
    renderChange({
      kind: 'update',
      name: 'notes',
      dependents: ['caller'],
      before: content,
      after: { ...content, instruction: 'Write the long notes.' },
    })
    expect(screen.queryByText(/\/caller/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'meeting-notes' } })

    expect(screen.getByText(/\/caller/)).toBeInTheDocument()
  })

  it('shows what a delete removes as the read-only form, with the skills that mention it', () => {
    renderChange({ kind: 'delete', name: 'notes', dependents: ['caller'], ...content })

    expect(screen.getByText(/Still mentioned by: \/caller/)).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('Notes')
    expect(screen.getByLabelText('Slug')).toHaveValue('notes')
    expect(screen.getByLabelText('Instructions')).toHaveValue('Write the notes.')
    for (const field of ['Name', 'Slug', 'Instructions']) {
      expect(screen.getByLabelText(field)).toHaveAttribute('readonly')
    }
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('omits the mention line when nothing mentions the skill', () => {
    renderChange({ kind: 'delete', name: 'notes', dependents: [], ...content })

    expect(screen.queryByText(/Still mentioned by/)).toBeNull()
  })
})

describe('SkillChangePanel decisions', () => {
  it('ignores the submit button until the proposal has been on screen briefly, so a double-click cannot approve it', () => {
    const decisions: Decision[] = []
    const pending: PendingSkillChange = {
      id: 'test',
      change: { kind: 'update', name: 'notes', dependents: [], before: content, after: { ...content, label: 'New' } },
      decide: (outcome, values) => decisions.push({ outcome, values }),
    }
    render(<SkillChangePanel pending={pending} onClose={() => {}} />)

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(decisions).toEqual([])

    act(() => void getClock().tick(approvalArmDelayMs))

    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('approves a create with the values as proposed, and only when Create is pressed', async () => {
    const decisions = renderChange({ kind: 'create', name: 'notes', ...content })
    expect(decisions).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await flush()
    expect(decisions).toEqual([{ outcome: 'approved', values: { name: 'notes', ...content } }])
  })

  it("approves the text the user edited in the panel, not the agent's original", async () => {
    const decisions = renderChange({ kind: 'create', name: 'notes', ...content })

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Short Notes' } })
    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'short-notes' } })
    fireEvent.change(document.getElementById('skill-description')!, { target: { value: 'When asked' } })
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Write short notes.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await flush()
    expect(decisions).toEqual([
      {
        outcome: 'approved',
        values: {
          name: 'short-notes',
          label: 'Short Notes',
          description: 'When asked',
          instruction: 'Write short notes.',
        },
      },
    ])
  })

  it('shows a slug the library rejects beside the field and does not approve until it is fixed', async () => {
    const validate = async (values: SkillChangeValues) => (values.name === 'taken' ? 'Already exists.' : null)
    const decisions = renderChange({ kind: 'create', name: 'notes', ...content }, validate)

    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'taken' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await flush()
    expect(screen.getByText('Already exists.')).toBeInTheDocument()
    expect(decisions).toEqual([])

    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'free' } })
    expect(screen.queryByText('Already exists.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await flush()
    expect(decisions).toHaveLength(1)
    expect(decisions[0]!.values?.name).toBe('free')
  })

  it('denies a create when Cancel is pressed', () => {
    const decisions = renderChange({ kind: 'create', name: 'notes', ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(decisions).toEqual([{ outcome: 'denied', values: undefined }])
  })

  it('approves an update as shown without opening the form', () => {
    const decisions = renderChange({
      kind: 'update',
      name: 'notes',
      dependents: [],
      before: content,
      after: { ...content, instruction: 'Write the long notes.' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(decisions).toEqual([{ outcome: 'approved', values: undefined }])
  })

  it('lets the user press Edit to change an update in the form before approving it', async () => {
    const decisions = renderChange({
      kind: 'update',
      name: 'notes',
      dependents: [],
      before: content,
      after: { ...content, instruction: 'Write the long notes.' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Instructions')).toHaveValue('Write the long notes.')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Longer Notes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await flush()
    expect(decisions).toEqual([
      {
        outcome: 'approved',
        values: { name: 'notes', ...content, label: 'Longer Notes', instruction: 'Write the long notes.' },
      },
    ])
  })

  it('asks the Settings delete question before approving a delete', async () => {
    const decisions = renderChange({ kind: 'delete', name: 'notes', dependents: [], ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()
    expect(decisions).toEqual([])
    expect(screen.getByRole('alertdialog', { name: 'Delete Notes?' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete skill' }))
    expect(decisions).toEqual([{ outcome: 'approved', values: undefined }])
  })

  it('warns about the skills that mention it, as Settings does', async () => {
    renderChange({ kind: 'delete', name: 'notes', dependents: ['caller'], ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()
    expect(screen.getByText(/One skill references this/)).toBeInTheDocument()
  })

  it('approves nothing when the delete question is cancelled', async () => {
    const decisions = renderChange({ kind: 'delete', name: 'notes', dependents: [], ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!)
    await flush()
    expect(decisions).toEqual([])
  })

  it('denies when Cancel is pressed on a delete', () => {
    const decisions = renderChange({ kind: 'delete', name: 'notes', dependents: [], ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(decisions).toEqual([{ outcome: 'denied', values: undefined }])
  })
})
