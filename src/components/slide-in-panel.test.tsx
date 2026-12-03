/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { useState } from 'react'
import { SlideInPanel } from './slide-in-panel'

const Page = ({ autoFocusField = false }: { autoFocusField?: boolean }) => {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        New
      </button>
      <button type="button">Elsewhere</button>
      <SlideInPanel open={open} width="400px">
        {open && (
          <>
            <input aria-label="Name" autoFocus={autoFocusField} />
            <button type="button" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </>
        )}
      </SlideInPanel>
      <button type="button" onClick={() => setOpen(false)}>
        Close from outside
      </button>
    </div>
  )
}

const openFrom = (name: string) => {
  const opener = screen.getByRole('button', { name })
  opener.focus()
  fireEvent.click(opener)
  return opener
}

describe('SlideInPanel focus return', () => {
  afterEach(cleanup)

  it('returns focus to the opener when the panel closes from inside', () => {
    render(<Page />)
    const opener = openFrom('New')
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    cancel.focus()
    fireEvent.click(cancel)
    expect(document.activeElement).toBe(opener)
  })

  it('remembers the opener even when a field autofocuses during commit', () => {
    render(<Page autoFocusField />)
    const opener = openFrom('New')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(opener)
  })

  it('leaves focus alone when it is already outside the panel', () => {
    render(<Page />)
    openFrom('New')
    const outside = screen.getByRole('button', { name: 'Close from outside' })
    outside.focus()
    fireEvent.click(outside)
    expect(document.activeElement).toBe(outside)
  })
})
