/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test'

import { useConfigStore } from '@/api/config-store'
import * as posthog from '@/lib/posthog'
import { ThemeProvider } from '@/lib/theme-provider'
import { initialLocalSettings, useLocalSettingsStore } from '@/stores/local-settings-store'

import { ThemeModeToggleGroup, ThemeToggleGroup } from './theme-toggle-group'

// Rendered under the REAL ThemeProvider: the provider only
// touches the DOM root class and matchMedia on web, both available here.
const renderGroup = () =>
  render(
    <ThemeProvider>
      <ThemeToggleGroup />
    </ThemeProvider>,
  )

describe('ThemeToggleGroup', () => {
  let trackEvent: Mock<typeof posthog.trackEvent>

  beforeEach(() => {
    trackEvent = spyOn(posthog, 'trackEvent').mockImplementation(() => {})
    useLocalSettingsStore.getState().setLocalSetting('theme', 'system')
  })

  afterEach(() => {
    cleanup()
    trackEvent.mockRestore()
    // Don't leak a chosen theme into other suites; unset is what lets the branding default apply.
    useLocalSettingsStore.getState().setLocalSetting('theme', initialLocalSettings.theme)
    document.documentElement.classList.remove('light', 'dark')
  })

  it('renders all three options with the current theme selected', () => {
    renderGroup()

    expect(screen.getByRole('radio', { name: 'Light mode' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Dark mode' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'System theme' })).toHaveAttribute('data-state', 'on')
  })

  it('selecting an option persists the theme and applies the root class', () => {
    renderGroup()

    fireEvent.click(screen.getByRole('radio', { name: 'Dark mode' }))

    expect(useLocalSettingsStore.getState().theme).toBe('dark')
    expect(screen.getByRole('radio', { name: 'Dark mode' })).toHaveAttribute('data-state', 'on')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(trackEvent).toHaveBeenCalledWith('settings_theme_set', { theme: 'dark' })
  })

  describe('operator default theme', () => {
    afterEach(() => {
      useConfigStore.setState({ config: {} })
    })

    it('follows branding.defaultThemeMode until the user picks a theme', () => {
      useLocalSettingsStore.getState().setLocalSetting('theme', null)
      useConfigStore.setState({ config: { branding: { defaultThemeMode: 'dark' } } })
      renderGroup()

      expect(screen.getByRole('radio', { name: 'Dark mode' })).toHaveAttribute('data-state', 'on')
      expect(document.documentElement.classList.contains('dark')).toBe(true)

      fireEvent.click(screen.getByRole('radio', { name: 'Light mode' }))

      expect(useLocalSettingsStore.getState().theme).toBe('light')
      expect(document.documentElement.classList.contains('light')).toBe(true)
    })

    it('falls back to system with no choice and no operator default', () => {
      useLocalSettingsStore.getState().setLocalSetting('theme', null)
      renderGroup()

      expect(screen.getByRole('radio', { name: 'System theme' })).toHaveAttribute('data-state', 'on')
    })
  })

  it('re-clicking the selected option keeps it selected (no deselect to empty)', () => {
    renderGroup()

    fireEvent.click(screen.getByRole('radio', { name: 'System theme' }))

    expect(useLocalSettingsStore.getState().theme).toBe('system')
    expect(screen.getByRole('radio', { name: 'System theme' })).toHaveAttribute('data-state', 'on')
  })
})

describe('ThemeModeToggleGroup', () => {
  afterEach(() => {
    cleanup()
  })

  it('offers only the modes it is given', () => {
    render(<ThemeModeToggleGroup modes={['light', 'dark']} value="light" />)

    expect(screen.getByRole('radio', { name: 'Light mode' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Dark mode' })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'System theme' })).not.toBeInTheDocument()
  })

  it('shows the controlled value and reports a pick without holding a theme', () => {
    const onValueChange = mock((_: string) => {})
    render(<ThemeModeToggleGroup value="dark" onValueChange={onValueChange} />)

    expect(screen.getByRole('radio', { name: 'Dark mode' })).toHaveAttribute('data-state', 'on')
    fireEvent.click(screen.getByRole('radio', { name: 'Light mode' }))

    expect(onValueChange).toHaveBeenCalledWith('light')
    expect(screen.getByRole('radio', { name: 'Dark mode' })).toHaveAttribute('data-state', 'on')
  })
})
