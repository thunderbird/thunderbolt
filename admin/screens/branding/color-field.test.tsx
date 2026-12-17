/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ColorField } from './color-field'

const renderField = (props: Partial<Parameters<typeof ColorField>[0]> = {}) =>
  render(<ColorField id="color-brand" label="Brand" token="brand" placeholder="From primary" {...props} />)

describe('ColorField', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows what an unset color falls back to, with nothing to reset', () => {
    renderField()
    expect(screen.getByLabelText('Brand')).toHaveAttribute('placeholder', 'From primary')
    expect(screen.getByText('brand')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset Brand' })).not.toBeInTheDocument()
  })

  it('offers a reset once set', () => {
    const onClear = mock(() => {})
    renderField({ value: '#ff0000', onClear })
    expect(screen.getByLabelText('Brand')).toHaveValue('#ff0000')
    fireEvent.click(screen.getByRole('button', { name: 'Reset Brand' }))
    expect(onClear).toHaveBeenCalled()
  })

  it('opens the picker from the swatch', () => {
    renderField({ value: '#ff0000' })
    const swatch = screen.getByRole('button', { name: 'Pick a color for Brand' })
    fireEvent.click(swatch)
    expect(swatch).toHaveAttribute('aria-expanded', 'true')
    expect(document.querySelector('.react-colorful')).toBeInTheDocument()
  })

  it('reports an error on the field', () => {
    renderField({ error: 'Enter a CSS color' })
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a CSS color')
    expect(screen.getByLabelText('Brand')).toHaveAttribute('aria-invalid', 'true')
  })
})
