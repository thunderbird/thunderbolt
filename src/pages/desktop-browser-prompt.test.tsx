/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { getClock } from '@/testing-library'
import { desktopDownloadsUrl } from '@/lib/download-links'
import { DesktopBrowserPrompt } from './desktop-browser-prompt'
import { launchTimeoutMs } from './use-open-desktop-app'

afterEach(cleanup)

const mount = (props: { externalUrl?: string } = {}, path = '/chats/new') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <DesktopBrowserPrompt {...props} />
    </MemoryRouter>,
  )

describe('DesktopBrowserPrompt', () => {
  it('shows open, download and open-in-browser actions', () => {
    mount({ externalUrl: 'https://example.com/' })
    expect(screen.getByRole('button', { name: 'Open in desktop app' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Download desktop app' }).getAttribute('href')).toBe(desktopDownloadsUrl)
    expect(screen.getByRole('link', { name: 'Open in your browser' }).getAttribute('href')).toBe('https://example.com/')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps both actions and explains the fallback when nothing opens', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Open in desktop app' }))
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => {
      await getClock().tickAsync(launchTimeoutMs)
    })
    expect(screen.getByRole('status').textContent).toContain('download the desktop app')
    expect(screen.getByRole('button', { name: 'Open in desktop app' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Download desktop app' })).toBeTruthy()
  })

  it('shows no fallback when the window loses focus after the click', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Open in desktop app' }))
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    await act(async () => {
      await getClock().tickAsync(launchTimeoutMs * 2)
    })
    expect(screen.queryByRole('status')).toBeNull()
  })
})
