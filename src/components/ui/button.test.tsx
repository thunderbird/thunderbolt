/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'

import { Button } from './button'

afterEach(cleanup)

describe('Button', () => {
  it('reserves matching border geometry for gradient and outlined buttons', () => {
    render(
      <>
        <Button>Save</Button>
        <Button variant="outline">Cancel</Button>
      </>,
    )

    expect(screen.getByRole('button', { name: 'Save' })).toHaveClass('border', 'border-transparent')
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveClass('border')
  })

  it('disables the button and exposes a busy state with its loading label', () => {
    render(
      <Button isLoading loadingLabel="Saving…">
        Save
      </Button>,
    )

    const button = screen.getByRole('button', { name: 'Saving…' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveClass('disabled:[background-image:var(--gradient-brand)]')
    expect(button.querySelector('.animate-spin')).toBeInTheDocument()
  })

  it('keeps ordinary disabled primary buttons neutral', () => {
    render(<Button disabled>Save</Button>)

    expect(screen.getByRole('button', { name: 'Save' })).not.toHaveClass(
      'disabled:[background-image:var(--gradient-brand)]',
    )
  })

  it('does not apply the loading state to non-primary variants', () => {
    render(
      <Button variant="destructive" isLoading loadingLabel="Deleting…">
        Delete
      </Button>,
    )

    expect(screen.getByRole('button', { name: 'Deleting…' })).not.toHaveClass(
      'disabled:[background-image:var(--gradient-brand)]',
    )
  })

  it('slots onto a single anchor child with asChild', () => {
    render(
      <Button asChild>
        <a href="https://example.com">Install guide</a>
      </Button>,
    )

    const link = screen.getByRole('link', { name: 'Install guide' })
    expect(link).toHaveAttribute('data-slot', 'button')
  })

  it('makes a loading slotted link inert before invoking its click handler', () => {
    const onClick = mock(() => {})
    render(
      <Button asChild isLoading onClick={onClick}>
        <a href="https://example.com">Install guide</a>
      </Button>,
    )

    const link = screen.getByRole('link', { name: 'Install guide' })
    fireEvent.click(link)

    expect(link).toHaveAttribute('aria-disabled', 'true')
    expect(link).toHaveAttribute('aria-busy', 'true')
    expect(link).toHaveAttribute('tabindex', '-1')
    expect(onClick).not.toHaveBeenCalled()
  })

  it('shows its title as a tooltip on keyboard focus, not as a native title', async () => {
    render(<Button title="Save draft">Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })

    expect(button).not.toHaveAttribute('title')
    fireEvent.focus(button)
    expect((await screen.findByRole('tooltip')).textContent).toBe('Save draft')
  })

  it('dismisses the tooltip with Escape', async () => {
    render(<Button title="Save draft">Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })

    fireEvent.focus(button)
    await screen.findByRole('tooltip')
    fireEvent.keyDown(button, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  })

  it('names an icon-only button from its title', () => {
    render(
      <Button size="icon" title="Copy message">
        <svg />
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Copy message' })
    expect(button).toHaveAttribute('aria-label', 'Copy message')
    expect(button).not.toHaveAttribute('title')
  })

  it('does not describe a button by its tooltip when the title already names it', async () => {
    render(
      <Button size="icon" title="Copy message">
        <svg />
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Copy message' })

    fireEvent.focus(button)
    await screen.findByRole('tooltip')
    expect(button).not.toHaveAttribute('aria-describedby')
  })

  it('does not describe a button by its tooltip when its name starts with the title', async () => {
    render(
      <Button size="icon" title="Copy message" aria-label="Copy message: Hello world">
        <svg />
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Copy message: Hello world' })

    fireEvent.focus(button)
    await screen.findByRole('tooltip')
    expect(button).not.toHaveAttribute('aria-describedby')
  })

  it('describes a button by its tooltip when the title adds to its text name', async () => {
    render(<Button title="Save draft">Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })

    fireEvent.focus(button)
    await screen.findByRole('tooltip')
    expect(button).toHaveAttribute('aria-describedby')
  })

  it('does not reopen its tooltip by itself after being disabled and re-enabled', async () => {
    const { rerender } = render(<Button title="Save draft">Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })
    fireEvent.focus(button)
    await screen.findByRole('tooltip')

    rerender(
      <Button title="Save draft" isLoading>
        Save
      </Button>,
    )
    rerender(<Button title="Save draft">Save</Button>)

    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('keeps the native title on a disabled button, which cannot show a tooltip', () => {
    render(
      <Button size="icon" title="Wait for the response to finish" disabled>
        <svg />
      </Button>,
    )
    const button = screen.getByRole('button')
    expect(button).toHaveAttribute('title', 'Wait for the response to finish')
    fireEvent.focus(button)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
