/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'bun:test'
import { CopyMessageButton } from './copy-message-button'

describe('CopyMessageButton', () => {
  it('names the button with an excerpt of the message', () => {
    render(<CopyMessageButton text="Hello world" />)
    expect(screen.getByRole('button', { name: 'Copy message: Hello world' })).toBeInTheDocument()
  })

  it('falls back to a plain name when the message has no text to excerpt', () => {
    render(<CopyMessageButton text="" />)
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeInTheDocument()
  })
})
