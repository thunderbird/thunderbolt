/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { lengthSpecs } from './branding-fields'
import { LengthField } from './length-field'

describe('LengthField', () => {
  afterEach(() => {
    cleanup()
  })

  it('offers a unit choice and a named stepper', () => {
    const onStep = mock((_direction: 1 | -1) => {})
    render(<LengthField id="radius" label="Corner radius" onStep={onStep} {...lengthSpecs.radius} />)

    expect(screen.getByLabelText('Corner radius')).toHaveAttribute('inputmode', 'decimal')
    expect(screen.getByRole('combobox', { name: 'Unit for Corner radius' })).toHaveTextContent('rem')
    fireEvent.click(screen.getByRole('button', { name: 'Increase Corner radius' }))
    fireEvent.click(screen.getByRole('button', { name: 'Decrease Corner radius' }))
    expect(onStep.mock.calls).toEqual([[1], [-1]])
  })

  it('shows a lone unit as a suffix rather than a choice', () => {
    render(<LengthField id="opacity" label="Opacity" {...lengthSpecs['shadow-opacity']} />)
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByText('%')).toBeInTheDocument()
  })
})
