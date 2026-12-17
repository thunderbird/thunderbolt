/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ResetAllButton } from './reset-all-button'

describe('ResetAllButton', () => {
  afterEach(() => {
    cleanup()
  })

  it('resets after the confirmation', () => {
    const onReset = mock(() => {})
    render(<ResetAllButton onReset={onReset} />)

    fireEvent.click(screen.getByRole('button', { name: 'Reset all' }))
    expect(onReset).not.toHaveBeenCalled()

    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reset all' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('leaves everything alone on cancel', () => {
    const onReset = mock(() => {})
    render(<ResetAllButton onReset={onReset} />)

    fireEvent.click(screen.getByRole('button', { name: 'Reset all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onReset).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})
