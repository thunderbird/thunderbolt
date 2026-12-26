/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { SectionCard } from './section-card'

describe('SectionCard', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders the title and content', () => {
    render(<SectionCard title="Appearance">Body</SectionCard>)
    expect(screen.getByRole('heading', { level: 3, name: 'Appearance' })).toBeInTheDocument()
    expect(screen.getByText('Body')).toBeInTheDocument()
  })

  it('puts an action on the title row', () => {
    render(
      <SectionCard title="Appearance" action={<button type="button">Reset section</button>}>
        Body
      </SectionCard>,
    )
    const heading = screen.getByRole('heading', { level: 3, name: 'Appearance' })
    expect(heading.parentElement).toContainElement(screen.getByRole('button', { name: 'Reset section' }))
  })
})
