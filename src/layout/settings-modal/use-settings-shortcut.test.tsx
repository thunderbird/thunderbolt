/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { SettingsLocationProvider, useSettingsLocationContext, useSettingsLocations } from './settings-location'
import { useSettingsShortcut } from './use-settings-shortcut'

/** Mirrors the app: the shell renders the page under Settings, the hook runs inside it. */
const renderShortcut = (entry: string | { pathname: string; state: unknown }) =>
  renderHook(
    () => {
      useSettingsShortcut()
      return { shellPath: useLocation().pathname, settings: useSettingsLocationContext().settingsLocation }
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => {
        const Shell = () => {
          const locations = useSettingsLocations()
          return (
            <SettingsLocationProvider value={locations}>
              <Routes location={locations.appLocation}>
                <Route path="*" element={children} />
              </Routes>
            </SettingsLocationProvider>
          )
        }
        return (
          <MemoryRouter initialEntries={[entry]}>
            <Shell />
          </MemoryRouter>
        )
      },
    },
  )

const pressShortcut = () =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true }))
  })

describe('useSettingsShortcut', () => {
  it('opens Settings over the current page', () => {
    const { result } = renderShortcut('/chats/abc')

    pressShortcut()

    expect(result.current.settings?.pathname).toBe('/settings/preferences')
    expect(result.current.shellPath).toBe('/chats/abc')
  })

  it('does nothing while Settings is already open', () => {
    const background = { pathname: '/chats/abc', search: '', hash: '', state: null, key: 'bg' }
    const { result } = renderShortcut({ pathname: '/settings/models', state: { backgroundLocation: background } })

    pressShortcut()

    expect(result.current.settings?.pathname).toBe('/settings/models')
  })
})
