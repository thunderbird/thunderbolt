/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { ContentViewProvider, useContentView } from '@/content-view/context'
import type { PendingSkillChange, SkillChange } from './skill-change'
import { SkillChangePrompt } from './skill-change-prompt'

afterEach(cleanup)

const content = { label: 'Notes', description: 'When asked for notes', instruction: 'Write the notes.' }

const CloseView = () => <button onClick={useContentView().close}>Close view</button>

const ViewType = () => <p data-testid="view-type">{String(useContentView().state.type)}</p>

const renderCard = (change: SkillChange) => {
  const decisions: string[] = []
  const pending: PendingSkillChange = { id: 'a', change, decide: (outcome) => decisions.push(outcome) }
  const ui = (
    <>
      <SkillChangePrompt pending={pending} />
      <ViewType />
      <CloseView />
    </>
  )
  const view = render(<ContentViewProvider trackEvent={() => {}}>{ui}</ContentViewProvider>)
  return { decisions, view, ui }
}

describe('SkillChangePrompt', () => {
  it.each([
    [{ kind: 'create', name: 'notes', ...content } as SkillChange, 'Create the skill /notes?'],
    [
      { kind: 'update', name: 'notes', dependents: [], before: content, after: content } as SkillChange,
      'Update the skill /notes?',
    ],
    [
      {
        kind: 'update',
        name: 'a',
        rename: { to: 'b' },
        dependents: [],
        before: content,
        after: content,
      } as SkillChange,
      'Rename the skill /a to /b?',
    ],
    [{ kind: 'delete', name: 'notes', dependents: [], ...content } as SkillChange, 'Delete the skill /notes?'],
  ])('asks the question for each kind of change', (change, heading) => {
    renderCard(change)

    expect(screen.getByRole('dialog', { name: heading })).toBeInTheDocument()
  })

  it('opens the review in the side panel, and Review reopens it once it is closed', () => {
    renderCard({ kind: 'create', name: 'notes', ...content })
    expect(screen.getByTestId('view-type')).toHaveTextContent('skill-change')
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Close view' }))
    expect(screen.getByTestId('view-type')).toHaveTextContent('null')

    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    expect(screen.getByTestId('view-type')).toHaveTextContent('skill-change')
  })

  it('takes the review down with the card and brings it back when the card returns', () => {
    const { view, ui } = renderCard({ kind: 'create', name: 'notes', ...content })
    const withCard = (shown: boolean) => (
      <ContentViewProvider trackEvent={() => {}}>{shown ? ui : <ViewType />}</ContentViewProvider>
    )

    view.rerender(withCard(false))
    expect(screen.getByTestId('view-type')).toHaveTextContent('null')

    view.rerender(withCard(true))
    expect(screen.getByTestId('view-type')).toHaveTextContent('skill-change')
  })

  it('denies from the card without opening the form', () => {
    const { decisions } = renderCard({ kind: 'delete', name: 'notes', dependents: [], ...content })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(decisions).toEqual(['denied'])
  })
})
