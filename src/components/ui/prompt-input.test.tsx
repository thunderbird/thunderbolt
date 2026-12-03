/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { PromptInput } from './prompt-input'

const renderComposer = (isStreaming: boolean) => (
  <PromptInput value="" onChange={() => {}} isStreaming={isStreaming} onStop={() => {}} />
)

describe('PromptInput Stop button', () => {
  afterEach(cleanup)

  it('keeps focus in the composer when the turn ends while Stop has keyboard focus', async () => {
    const { rerender } = render(renderComposer(true))
    screen.getByRole('button', { name: 'Stop generating' }).focus()
    await act(async () => {
      rerender(renderComposer(false))
    })
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }))
  })

  it('leaves focus alone when Stop did not have it', async () => {
    const { rerender } = render(renderComposer(true))
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    await act(async () => {
      rerender(renderComposer(false))
    })
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })
})
