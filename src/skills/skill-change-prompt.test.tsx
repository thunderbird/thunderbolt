/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import type { PendingSkillChange, SkillChange, SkillChangeOutcome } from './skill-change'
import { SkillChangePrompt } from './skill-change-prompt'

afterEach(cleanup)

const content = { label: 'Notes', description: 'When asked for notes', instruction: 'Write the notes.' }

const renderChange = (change: SkillChange) => {
  const decisions: SkillChangeOutcome[] = []
  const pending: PendingSkillChange = { change, decide: (outcome) => decisions.push(outcome) }
  render(<SkillChangePrompt pending={pending} />)
  return decisions
}

describe('SkillChangePrompt headings and content', () => {
  it('shows the whole new skill for a create', () => {
    renderChange({ kind: 'create', name: 'notes', ...content })

    expect(screen.getByRole('dialog', { name: 'Create the skill /notes?' })).toBeInTheDocument()
    expect(screen.getByText('Notes')).toBeInTheDocument()
    expect(screen.getByText('When asked for notes')).toBeInTheDocument()
    expect(screen.getByText('Write the notes.')).toBeInTheDocument()
  })

  it('shows only the fields an update changes, with only the added words highlighted', () => {
    const { container } = render(
      <SkillChangePrompt
        pending={{
          change: {
            kind: 'update',
            name: 'notes',
            before: content,
            after: { ...content, instruction: 'Write the long notes.' },
          },
          decide: () => {},
        }}
      />,
    )

    expect(screen.getByRole('dialog', { name: 'Update the skill /notes?' })).toBeInTheDocument()
    expect(screen.getByText('Instructions')).toBeInTheDocument()
    expect(screen.queryByText('Description')).toBeNull()
    expect(screen.queryByText('Name')).toBeNull()
    expect(container.querySelector('.bg-green-500\\/20')?.textContent?.trim()).toBe('long')
    expect(container.querySelector('.line-through')).toBeNull()
  })

  it('shows a rename as a slug diff and lists the skills that still mention the old slug', () => {
    renderChange({
      kind: 'update',
      name: 'old-name',
      rename: { to: 'new-name', dependents: ['caller', 'other'] },
      before: content,
      after: content,
    })

    expect(screen.getByRole('dialog', { name: 'Rename the skill /old-name to /new-name?' })).toBeInTheDocument()
    expect(screen.getByText('Slug')).toBeInTheDocument()
    expect(screen.getByText(/\/caller, \/other/)).toBeInTheDocument()
    // Unchanged text fields are left out.
    expect(screen.queryByText('Instructions')).toBeNull()
  })

  it('shows what a delete removes and which skills mention it', () => {
    renderChange({ kind: 'delete', name: 'notes', dependents: ['caller'], ...content })

    expect(screen.getByRole('dialog', { name: 'Delete the skill /notes?' })).toBeInTheDocument()
    expect(screen.getByText(/Still mentioned by: \/caller/)).toBeInTheDocument()
    expect(screen.getByText('Write the notes.')).toBeInTheDocument()
  })

  it('omits the mention line when nothing mentions the skill', () => {
    renderChange({ kind: 'delete', name: 'notes', dependents: [], ...content })

    expect(screen.queryByText(/Still mentioned by/)).toBeNull()
  })
})

describe('SkillChangePrompt decisions', () => {
  it('approves when Approve is pressed, and only then', () => {
    const decisions = renderChange({ kind: 'create', name: 'notes', ...content })
    expect(decisions).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    expect(decisions).toEqual(['approved'])
  })

  it('denies when Deny is pressed', () => {
    const decisions = renderChange({ kind: 'delete', name: 'notes', dependents: [], ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))

    expect(decisions).toEqual(['denied'])
  })
})

describe('SkillChangePrompt layout', () => {
  it('caps the card and scrolls its content, with the buttons outside the scrolling region', () => {
    renderChange({ kind: 'create', name: 'notes', ...content })

    const card = screen.getByRole('dialog')
    const approve = screen.getByRole('button', { name: 'Approve' })
    const scroller = card.querySelector('.overflow-y-auto')

    expect(card.className).toContain('max-h-[60dvh]')
    expect(scroller).not.toBeNull()
    expect(scroller!.contains(approve)).toBe(false)
    expect(card.contains(approve)).toBe(true)
  })
})
