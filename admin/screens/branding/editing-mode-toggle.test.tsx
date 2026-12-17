/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { EditingModeToggle } from './editing-mode-toggle'

describe('EditingModeToggle', () => {
  afterEach(() => {
    cleanup()
  })

  it('offers only Light and Dark', () => {
    render(<EditingModeToggle value="light" />)

    expect(screen.getByRole('radio', { name: 'Light mode' })).toHaveAttribute('data-state', 'on')
    expect(screen.getByRole('radio', { name: 'Dark mode' })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'System theme' })).not.toBeInTheDocument()
  })

  it('reports the mode that is picked', () => {
    const onValueChange = mock((_: 'light' | 'dark') => {})
    render(<EditingModeToggle value="light" onValueChange={onValueChange} />)

    fireEvent.click(screen.getByRole('radio', { name: 'Dark mode' }))

    expect(onValueChange).toHaveBeenCalledWith('dark')
  })
})
