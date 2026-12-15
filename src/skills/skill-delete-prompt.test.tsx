/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { PendingSkillDelete } from './skill-delete'
import { deleteArmDelayMs, SkillDeletePrompt } from './skill-delete-prompt'

const pendingFor = (dependents: string[] = []): PendingSkillDelete => ({
  id: 'p1',
  skill: { name: 'notes', label: 'Notes', dependents },
  decide: mock(() => {}),
})

const arm = () => act(() => getClock().tick(deleteArmDelayMs))

describe('SkillDeletePrompt', () => {
  afterEach(cleanup)

  it('asks the Settings question and approves on confirm', () => {
    const pending = pendingFor()
    render(<SkillDeletePrompt pending={pending} />)
    arm()

    expect(screen.getByRole('alertdialog', { name: 'Delete Notes (/notes)?' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete skill' }))

    expect(pending.decide).toHaveBeenCalledWith('approved')
  })

  it('denies on Cancel', () => {
    const pending = pendingFor()
    render(<SkillDeletePrompt pending={pending} />)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(pending.decide).toHaveBeenCalledWith('denied')
  })

  it('warns about the skills that mention it', () => {
    render(<SkillDeletePrompt pending={pendingFor(['caller'])} />)

    expect(screen.getByRole('alertdialog', { name: 'Delete Notes (/notes)?' })).toBeInTheDocument()
    expect(screen.getByText(/One skill references this/)).toBeInTheDocument()
  })

  it('ignores the confirm button until it has been on screen briefly, so a double-click cannot confirm the next one', () => {
    const pending = pendingFor()
    render(<SkillDeletePrompt pending={pending} />)

    expect(screen.getByRole('button', { name: 'Delete skill' })).toBeDisabled()
    arm()
    expect(screen.getByRole('button', { name: 'Delete skill' })).toBeEnabled()
  })
})
