/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { AdminServerUnavailableError } from '../api/admin-http'
import { ListErrorState } from './list-error-state'

describe('ListErrorState', () => {
  afterEach(cleanup)

  it("announces what went wrong, in the error's own words", () => {
    render(<ListErrorState error={new AdminServerUnavailableError('unreachable')} onRetry={() => {}} />)

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText("Couldn't load this list")).toBeInTheDocument()
    expect(screen.getByText(/Can't reach the admin server/)).toBeInTheDocument()
  })

  it('retries from Try again', () => {
    const onRetry = mock(() => {})
    render(<ListErrorState error={new Error('boom')} onRetry={onRetry} />)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
