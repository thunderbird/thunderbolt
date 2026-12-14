/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { useFocusReturn } from './use-focus-return'

let returnFocus: ReturnType<typeof useFocusReturn> = () => {}

const Surface = ({ open }: { open: boolean }) => {
  returnFocus = useFocusReturn(open)
  return open ? <input aria-label="Inside" autoFocus /> : null
}

const Page = ({ open, mounted = true }: { open: boolean; mounted?: boolean }) => (
  <>
    <button type="button">Opener</button>
    <button type="button">Elsewhere</button>
    {mounted && <Surface open={open} />}
  </>
)

describe('useFocusReturn', () => {
  afterEach(() => {
    returnFocus = () => {}
  })

  it('returns focus to the opener once focus has fallen to the body', () => {
    const { rerender } = render(<Page open={false} />)
    screen.getByRole('button', { name: 'Opener' }).focus()
    rerender(<Page open />)
    expect(screen.getByRole('textbox', { name: 'Inside' })).toHaveFocus()

    rerender(<Page open={false} />)
    returnFocus()
    expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus()
  })

  it('remembers the opener of a surface that is already open on its first render', () => {
    const { rerender } = render(<Page open mounted={false} />)
    screen.getByRole('button', { name: 'Opener' }).focus()
    rerender(<Page open />)

    rerender(<Page open={false} />)
    returnFocus()
    expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus()
  })

  it('treats focus inside the closing container as lost', () => {
    const { rerender, container } = render(<Page open={false} />)
    screen.getByRole('button', { name: 'Opener' }).focus()
    rerender(<Page open />)

    returnFocus(container)
    expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus()
  })

  it('leaves focus that something else claimed', () => {
    const { rerender } = render(<Page open={false} />)
    screen.getByRole('button', { name: 'Opener' }).focus()
    rerender(<Page open />)
    rerender(<Page open={false} />)
    screen.getByRole('button', { name: 'Elsewhere' }).focus()

    returnFocus()
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus()
  })
})
