/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useConfigStore } from '@/api/config-store'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'
import { ThemeProvider, useResolvedTheme, useTheme } from './theme-provider'

const wrapper = ({ children }: { children: ReactNode }) => <ThemeProvider>{children}</ThemeProvider>

const isDark = () => document.documentElement.classList.contains('dark')

describe('ThemeProvider branding preview', () => {
  beforeEach(() => {
    useLocalSettingsStore.getState().setLocalSetting('theme', 'light')
  })

  afterEach(() => {
    useConfigStore.setState({ brandingPreview: undefined })
    useLocalSettingsStore.getState().setLocalSetting('theme', null)
  })

  it('flips the theme to the preview mode and restores the user theme when cleared', () => {
    const { result } = renderHook(() => ({ resolved: useResolvedTheme(), theme: useTheme().theme }), { wrapper })
    expect(result.current.resolved).toBe('light')
    expect(isDark()).toBe(false)

    act(() => useConfigStore.getState().setBrandingPreview({ branding: {}, mode: 'dark' }))
    expect(result.current.resolved).toBe('dark')
    expect(isDark()).toBe(true)

    act(() => useConfigStore.getState().setBrandingPreview(undefined))
    expect(result.current.resolved).toBe('light')
    expect(isDark()).toBe(false)
  })

  it("never overwrites the user's saved theme", () => {
    renderHook(() => useTheme(), { wrapper })
    act(() => useConfigStore.getState().setBrandingPreview({ branding: {}, mode: 'dark' }))

    expect(useLocalSettingsStore.getState().theme).toBe('light')
  })
})
