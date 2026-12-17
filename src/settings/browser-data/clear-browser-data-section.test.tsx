/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as platform from '@/lib/platform'
import { ClearBrowserDataSection } from './clear-browser-data-section'

let commands: string[] = []
let desktop: ReturnType<typeof spyOn>

beforeEach(() => {
  commands = []
  desktop = spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
  mockIPC((command) => {
    commands.push(command)
  })
})

afterEach(() => {
  desktop.mockRestore()
  clearMocks()
})

describe('ClearBrowserDataSection', () => {
  it('clears every browser profile once the user confirms', async () => {
    render(<ClearBrowserDataSection />)
    fireEvent.click(screen.getByLabelText('Browser Data'))
    expect(commands).toEqual([])

    fireEvent.click(await screen.findByRole('button', { name: 'Clear Browser Data' }))

    await waitFor(() => expect(commands).toEqual(['browser_clear_all_profiles']))
  })

  it('renders nothing outside the desktop app', () => {
    desktop.mockReturnValue(false)
    const { container } = render(<ClearBrowserDataSection />)
    expect(container).toBeEmptyDOMElement()
  })
})
