/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'
import { MemoryRouter, useNavigate, type Location } from 'react-router'
import { useSettingsLocations } from './settings-location'

const renderAt = (entry: string | Partial<Location>) =>
  renderHook(() => ({ locations: useSettingsLocations(), navigate: useNavigate() }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
    ),
  })

describe('useSettingsLocations', () => {
  it('passes an app URL straight through, with no modal', () => {
    const { result } = renderAt('/chats/abc')

    expect(result.current.locations.appLocation.pathname).toBe('/chats/abc')
    expect(result.current.locations.settingsLocation).toBeNull()
  })

  it('renders a new chat under a cold-loaded settings URL', () => {
    const { result } = renderAt('/settings/models')

    expect(result.current.locations.appLocation.pathname).toBe('/chats/new')
    expect(result.current.locations.settingsLocation?.pathname).toBe('/settings/models')
  })

  it('keeps the page Settings was opened over', () => {
    const { result } = renderAt('/chats/abc')
    const background = result.current.locations.appLocation

    act(() => result.current.navigate('/settings/models', { state: { backgroundLocation: background } }))

    expect(result.current.locations.appLocation.pathname).toBe('/chats/abc')
    expect(result.current.locations.settingsLocation?.pathname).toBe('/settings/models')
  })

  it('falls back to the last app page for a plain link into Settings', () => {
    const { result } = renderAt('/agents')

    act(() => result.current.navigate('/settings/connections'))

    expect(result.current.locations.appLocation.pathname).toBe('/agents')
  })
})
