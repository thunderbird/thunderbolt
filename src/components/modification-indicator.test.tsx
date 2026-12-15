/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getClock } from '@/testing-library'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, mock } from 'bun:test'
import { useState } from 'react'
import { ModificationIndicator } from './modification-indicator'

const renderIndicator = (hasModifications: boolean, onReset = mock()) =>
  render(
    <ModificationIndicator as="label" hasModifications={hasModifications} onReset={onReset}>
      Language
    </ModificationIndicator>,
  )

describe('ModificationIndicator', () => {
  it('renders the modified trigger as a real button inside a plain label', () => {
    const { container } = renderIndicator(true)

    const trigger = screen.getByRole('button', { name: 'Language' })
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger).toHaveAttribute('type', 'button')
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')

    const label = container.querySelector('label')!
    expect(label).toContainElement(trigger)
    for (const attr of ['aria-label', 'aria-haspopup', 'aria-expanded', 'data-state', 'type']) {
      expect(label).not.toHaveAttribute(attr)
    }
  })

  it('names the button by its visible text alone and describes the modified state', () => {
    render(
      <ModificationIndicator id="lbl" hasModifications onReset={mock()}>
        Language
      </ModificationIndicator>,
    )

    const trigger = screen.getByRole('button', { name: 'Language' })
    expect(trigger).not.toHaveAttribute('aria-label')
    expect(trigger).toHaveAccessibleDescription("You've customized this setting.")
    expect(document.getElementById('lbl')).toHaveTextContent(/^Language$/)
  })

  it('renders no button when unmodified', () => {
    renderIndicator(false)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('opens with Enter, Space and closes with Escape, returning focus to the trigger', async () => {
    const user = userEvent.setup({ delay: null })
    renderIndicator(true)
    const trigger = screen.getByRole('button', { name: 'Language' })

    await user.tab()
    expect(trigger).toHaveFocus()

    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'Reset to Default' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.queryByRole('button', { name: 'Reset to Default' })).toBeNull()
    expect(trigger).toHaveFocus()

    await user.keyboard(' ')
    expect(await screen.findByRole('button', { name: 'Reset to Default' })).toBeInTheDocument()
  })

  it('calls onReset from the popover', async () => {
    const user = userEvent.setup({ delay: null })
    const onReset = mock()
    renderIndicator(true, onReset)

    await user.click(screen.getByRole('button', { name: 'Language' }))
    await user.click(await screen.findByRole('button', { name: 'Reset to Default' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  const ResettableIndicator = ({ resetLater }: { resetLater?: boolean }) => {
    const [modified, setModified] = useState(true)
    return (
      <>
        <button type="button">Before</button>
        <ModificationIndicator
          hasModifications={modified}
          onReset={() => (resetLater ? setTimeout(() => setModified(false), 50) : setModified(false))}
        >
          Language
        </ModificationIndicator>
        <button type="button">After</button>
      </>
    )
  }

  for (const resetLater of [false, true]) {
    it(`keeps focus on the label after a reset${resetLater ? ' that lands later' : ''}, so Tab continues from there`, async () => {
      const user = userEvent.setup({ delay: null })
      render(<ResettableIndicator resetLater={resetLater} />)

      await user.click(screen.getByRole('button', { name: 'Language' }))
      await user.click(await screen.findByRole('button', { name: 'Reset to Default' }))
      await act(async () => {
        await getClock().runAllAsync()
      })

      expect(screen.queryByRole('button', { name: 'Language' })).toBeNull()
      expect(screen.getByText('Language')).toHaveFocus()
      await user.tab()
      expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
    })
  }

  it('leaves focus alone when the user moved on before a slow reset landed', async () => {
    const user = userEvent.setup({ delay: null })
    render(<ResettableIndicator resetLater />)

    await user.click(screen.getByRole('button', { name: 'Language' }))
    await user.click(await screen.findByRole('button', { name: 'Reset to Default' }))
    await user.click(screen.getByRole('button', { name: 'After' }))
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.queryByRole('button', { name: 'Language' })).toBeNull()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
  })
})
