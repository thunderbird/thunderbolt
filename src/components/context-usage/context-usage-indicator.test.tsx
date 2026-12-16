/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { getClock } from '@/testing-library'
import { desktopWidth, mobileWidth, restoreViewport, setViewport } from '@/test-utils/viewport'
import { NothingToCompactError } from '@shared/agent-core/compaction-errors'
import { ContextUsageIndicator } from './context-usage-indicator'

afterEach(() => {
  cleanup()
  restoreViewport()
})

/** The button is named "Context usage", or "<percent> of context used" once usage shows. */
const contextUsageName = /^(Context usage|\S+ of context used)$/

/** Fill of the progress ring, read from its circle (the indicator shows no number). */
const ringPercent = () => {
  const ring = screen.getByRole('button', { name: contextUsageName }).querySelectorAll('circle')[1]
  const circumference = 2 * Math.PI * Number(ring.getAttribute('r'))
  return Math.round((1 - Number(ring.getAttribute('stroke-dashoffset')) / circumference) * 100)
}

describe.each([desktopWidth, mobileWidth])('ContextUsageIndicator at %dpx', (width) => {
  beforeEach(() => setViewport(width))
  it('disables compaction until a response supplies a checkpoint boundary', () => {
    const compact = mock(async () => {})
    render(<ContextUsageIndicator usedTokens={20} maxTokens={1_000} onCompact={compact} hasHistory={false} />)
    fireEvent.click(screen.getByRole('button', { name: '2% of context used' }))
    const button = screen.getByRole('button', { name: 'Compact now' })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(compact).not.toHaveBeenCalled()
    fireEvent.focus(button.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Nothing to compact yet.')
  })

  it('opens an accessible context menu with a pointer cursor and compacts immediately', async () => {
    const compact = mock(async () => {})
    render(<ContextUsageIndicator usedTokens={800} maxTokens={1000} onCompact={compact} />)
    const trigger = screen.getByRole('button', { name: '80% of context used' })
    expect(trigger).toHaveClass('cursor-pointer')
    expect(trigger).toHaveTextContent('')
    expect(ringPercent()).toBe(80)
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('800 of 1K Context Window')
    fireEvent.click(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    const menu = screen.getByRole('dialog')
    expect(menu).toHaveAccessibleName('Context usage')
    expect(menu).toHaveAttribute('data-slot', width === mobileWidth ? 'drawer-content' : 'popover-content')
    expect(within(menu).getByText('Using 800 of 1K Context Window')).toBeInTheDocument()
    if (width === mobileWidth) {
      expect(menu).toHaveAttribute('data-swipe-direction', 'down')
    }
    expect(screen.getByLabelText('Compaction instructions (optional)')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'View summary' })).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Compact now' })))
    expect(compact).toHaveBeenCalledWith(undefined)
    await act(async () => getClock().runAllAsync())
    expect(screen.queryByRole('button', { name: 'Compact now' })).toBeNull()
  })

  it('passes custom instructions and disables duplicate actions during the request', async () => {
    const pending = Promise.withResolvers<void>()
    const compact = mock(() => pending.promise)
    render(<ContextUsageIndicator usedTokens={20} maxTokens={1000} onCompact={compact} />)
    const trigger = screen.getByRole('button', { name: '2% of context used' })
    fireEvent.click(trigger)
    fireEvent.change(screen.getByLabelText('Compaction instructions (optional)'), {
      target: { value: '  Keep decisions  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
    expect(compact).toHaveBeenCalledWith('Keep decisions')
    expect(screen.getByRole('button', { name: 'Compacting context…' })).toBeDisabled()
    expect(trigger).toHaveAttribute('aria-busy', 'true')
    await act(async () => pending.resolve())
  })

  it('dismisses with Escape and keeps optional instructions when reopened', async () => {
    const compact = mock(async () => {})
    render(<ContextUsageIndicator usedTokens={800} maxTokens={1000} onCompact={compact} />)
    const trigger = screen.getByRole('button', { name: '80% of context used' })
    fireEvent.click(trigger)
    fireEvent.change(screen.getByLabelText('Compaction instructions (optional)'), {
      target: { value: 'Keep decisions' },
    })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await act(async () => getClock().runAllAsync())
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(trigger)
    expect(screen.getByLabelText('Compaction instructions (optional)')).toHaveValue('Keep decisions')
    expect(compact).not.toHaveBeenCalled()
  })

  it('keeps instructions after failure and allows a retry', async () => {
    const errorLog = spyOn(console, 'error').mockImplementation(() => {})
    const compact = mock(async () => {
      throw new Error('offline')
    })
    render(<ContextUsageIndicator usedTokens={20} maxTokens={1000} onCompact={compact} />)
    fireEvent.click(screen.getByRole('button', { name: '2% of context used' }))
    fireEvent.change(screen.getByLabelText('Compaction instructions (optional)'), {
      target: { value: 'Keep decisions' },
    })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Compact now' })))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not compact context')
    expect(screen.getByLabelText('Compaction instructions (optional)')).toHaveValue('Keep decisions')
    expect(screen.getByRole('button', { name: 'Compact now' })).toBeEnabled()
    expect(errorLog).toHaveBeenCalledWith('Context compaction failed', expect.any(Error))
    errorLog.mockRestore()
  })

  it('answers a too-short conversation without reporting a failure', async () => {
    const errorLog = spyOn(console, 'error')
    const compact = mock(async () => {
      throw new NothingToCompactError()
    })
    render(<ContextUsageIndicator usedTokens={20} maxTokens={1000} onCompact={compact} />)
    fireEvent.click(screen.getByRole('button', { name: '2% of context used' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Compact now' })))
    expect(screen.getByRole('status')).toHaveTextContent('Nothing to compact yet.')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Compact now' })).toBeEnabled()
    expect(errorLog).not.toHaveBeenCalled()
    errorLog.mockRestore()
  })

  it('explains the disabled action on hover and keyboard focus without adding menu text', async () => {
    render(<ContextUsageIndicator usedTokens={20} maxTokens={1000} onCompact={async () => {}} busy />)
    fireEvent.click(screen.getByRole('button', { name: '2% of context used' }))
    const button = screen.getByRole('button', { name: 'Compact now' })
    expect(button).toBeDisabled()
    expect(screen.queryByText('Wait for the current response to finish before compacting.')).toBeNull()
    const target = button.parentElement!
    expect(target.tabIndex).toBe(0)
    fireEvent.pointerMove(target, { pointerType: 'mouse' })
    await act(async () => {
      await getClock().tickAsync(1)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Wait for the current response to finish before compacting.')
    fireEvent.pointerLeave(target, { pointerType: 'mouse' })
    fireEvent.focus(target)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Wait for the current response to finish before compacting.')
  })

  it('explains unsupported agents and handles an unknown context window without NaN', () => {
    render(<ContextUsageIndicator usedTokens={0} maxTokens={0} />)
    const trigger = screen.getByRole('button', { name: 'Context usage' })
    expect(trigger.textContent).toBe('')
    fireEvent.click(trigger)
    expect(screen.queryByRole('button', { name: 'Compact now' })).toBeNull()
    expect(screen.getByText('This model or agent does not offer context compaction.')).toBeInTheDocument()
  })

  it('does not offer or send instructions for a command without argument support', async () => {
    const compact = mock(async () => {})
    const { rerender } = render(<ContextUsageIndicator usedTokens={null} maxTokens={null} onCompact={compact} />)
    const trigger = screen.getByRole('button', { name: 'Context usage' })
    expect(trigger.textContent).toBe('')
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Context usage is not available.')
    fireEvent.click(trigger)
    fireEvent.change(screen.getByLabelText('Compaction instructions (optional)'), {
      target: { value: 'Instructions from the previous capability' },
    })
    rerender(
      <ContextUsageIndicator usedTokens={null} maxTokens={null} onCompact={compact} supportsInstructions={false} />,
    )
    expect(screen.queryByRole('textbox')).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Compact now' })))
    expect(compact).toHaveBeenCalledWith(undefined)
  })

  it('opens a saved summary while busy and closes the menu without starting compaction', async () => {
    const compact = mock(async () => {})
    const view = mock(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
    })
    render(<ContextUsageIndicator usedTokens={800} maxTokens={1000} onCompact={compact} onViewSummary={view} busy />)
    const trigger = screen.getByRole('button', { name: '80% of context used' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'View summary' }))
    expect(view).toHaveBeenCalledTimes(1)
    await act(async () => getClock().runAllAsync())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(compact).not.toHaveBeenCalled()
  })

  it('shows no text for zero usage, even when the context limit is known', () => {
    render(<ContextUsageIndicator usedTokens={0} maxTokens={1000} />)
    const trigger = screen.getByRole('button', { name: 'Context usage' })
    expect(trigger.textContent).toBe('')
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Using 0 of 1K Context Window')
  })

  it.each([
    [null, 1000],
    [10, null],
    [10, 0],
    [10, -1],
    [-1, 1000],
  ])('treats usage %s / %s as unavailable', (usedTokens, maxTokens) => {
    render(<ContextUsageIndicator usedTokens={usedTokens} maxTokens={maxTokens} />)
    const trigger = screen.getByRole('button', { name: 'Context usage' })
    expect(trigger.textContent).toBe('')
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Context usage is not available.')
    fireEvent.click(trigger)
    expect(within(screen.getByRole('dialog')).queryByText(/Context Window/)).toBeNull()
  })

  it('caps an overflowing ring while retaining the actual usage in its details', () => {
    render(<ContextUsageIndicator usedTokens={1500} maxTokens={1000} />)
    const trigger = screen.getByRole('button', { name: '100% of context used' })
    expect(ringPercent()).toBe(100)
    expect(trigger).toHaveTextContent('')
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Using 1.5K of 1K Context Window')
  })
})
