/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ColorPickerPanel } from './color-picker-panel'

describe('ColorPickerPanel', () => {
  afterEach(() => {
    cleanup()
  })

  it('re-emits the color in the format that is picked', () => {
    const onChange = mock((_: string) => {})
    render(<ColorPickerPanel value="#ff0000" onChange={onChange} />)

    fireEvent.click(screen.getByRole('radio', { name: 'RGB' }))
    expect(onChange).toHaveBeenLastCalledWith('rgb(255 0 0)')

    fireEvent.click(screen.getByRole('radio', { name: 'HSL' }))
    expect(onChange).toHaveBeenLastCalledWith('hsl(0 100% 50%)')
  })

  it('holds an emptied channel until a number is typed', () => {
    const onChange = mock((_: string) => {})
    render(<ColorPickerPanel value="rgb(255 0 0)" onChange={onChange} />)
    const green = screen.getByLabelText('Green')

    fireEvent.change(green, { target: { value: '' } })
    expect(onChange).not.toHaveBeenCalled()
    expect(green).toHaveValue('')

    fireEvent.change(green, { target: { value: '128' } })
    expect(onChange).toHaveBeenLastCalledWith('rgb(255 128 0)')
    expect(green).toHaveValue('128')

    fireEvent.blur(green)
    expect(green).toHaveValue('128')
  })

  it('emits alpha from the opacity input', () => {
    const onChange = mock((_: string) => {})
    render(<ColorPickerPanel value="#ff0000" onChange={onChange} />)

    fireEvent.change(screen.getByLabelText('Opacity'), { target: { value: '50' } })

    expect(onChange).toHaveBeenLastCalledWith('#ff000080')
  })
})
