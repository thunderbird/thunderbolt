/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef, useState } from 'react'
import { SearchInput } from './search-input'

afterEach(cleanup)

const Controlled = () => {
  const [query, setQuery] = useState('')
  return <SearchInput aria-label="Search settings" value={query} onChange={(event) => setQuery(event.target.value)} />
}

describe('SearchInput clear', () => {
  it('clears a controlled field without a ref and returns focus to it', () => {
    render(<Controlled />)
    const input = screen.getByRole('textbox', { name: 'Search settings' })
    fireEvent.change(input, { target: { value: 'mem' } })
    expect(input).toHaveValue('mem')

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))

    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
  })

  it('clears an uncontrolled field and still forwards the ref', () => {
    const ref = createRef<HTMLInputElement>()
    render(<SearchInput ref={ref} aria-label="Filter" defaultValue="abc" />)
    expect(ref.current).toBe(screen.getByRole('textbox', { name: 'Filter' }) as HTMLInputElement)

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))

    expect(screen.getByRole('textbox', { name: 'Filter' })).toHaveValue('')
  })
})
