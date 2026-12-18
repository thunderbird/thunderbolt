/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  selectAllowCustomAgents,
  selectBrandLogo,
  selectBuiltInAgentEnabled,
  selectConfigSettled,
  selectDebugTranscriptsEnabled,
  selectMinimalMode,
  useConfigStore,
} from './config-store'

const storageKey = 'thunderbolt-config'

const resetStore = () => {
  useConfigStore.setState({
    config: {},
    configLoaded: false,
    forceUpgrade: undefined,
    forceUpgradeMinVersion: undefined,
    brandingPreview: undefined,
  })
  localStorage.removeItem(storageKey)
}

describe('config store', () => {
  beforeEach(resetStore)
  afterEach(resetStore)

  it('has empty config as initial state', () => {
    const { config } = useConfigStore.getState()
    expect(config).toEqual({})
  })

  it('updates config via updateConfig', () => {
    useConfigStore.getState().updateConfig({ builtInAgentEnabled: true })

    expect(useConfigStore.getState().config).toEqual({ builtInAgentEnabled: true })
  })

  it('preserves cached config when fetch fails (null scenario)', () => {
    // Simulate a successful fetch that populates the store
    useConfigStore.getState().updateConfig({ builtInAgentEnabled: true })

    // Simulate a failed fetch — caller would NOT call updateConfig
    const fetchResult = null
    if (fetchResult) {
      useConfigStore.getState().updateConfig(fetchResult)
    }

    // Store retains the cached value
    expect(useConfigStore.getState().config).toEqual({ builtInAgentEnabled: true })
  })

  it('replaces entire config on update', () => {
    useConfigStore.getState().updateConfig({ builtInAgentEnabled: true })
    useConfigStore.getState().updateConfig({ builtInAgentEnabled: false })

    expect(useConfigStore.getState().config).toEqual({ builtInAgentEnabled: false })
  })

  it('setForceUpgrade flips the transient flag and records the min version', () => {
    useConfigStore.getState().setForceUpgrade('5.0.0')

    expect(useConfigStore.getState().forceUpgrade).toBe(true)
    expect(useConfigStore.getState().forceUpgradeMinVersion).toBe('5.0.0')
  })

  it('does not persist the transient upgrade flag (only config is persisted)', () => {
    useConfigStore.getState().updateConfig({ minAppVersion: '2.0.0' })
    useConfigStore.getState().setForceUpgrade('2.0.0')

    const persisted = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
    expect(persisted.state.config).toEqual({ minAppVersion: '2.0.0' })
    expect(persisted.state.forceUpgrade).toBeUndefined()
    expect(persisted.state.forceUpgradeMinVersion).toBeUndefined()
  })

  it('never persists the branding preview', () => {
    useConfigStore.getState().updateConfig({ minAppVersion: '2.0.0' })
    useConfigStore.getState().setBrandingPreview({ branding: { appName: 'Draft' }, mode: 'dark' })

    expect(useConfigStore.getState().brandingPreview?.mode).toBe('dark')
    const persisted = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
    expect(persisted.state.brandingPreview).toBeUndefined()
  })
})

describe('selectBuiltInAgentEnabled', () => {
  it('defaults to enabled when the flag is absent (offline/standalone)', () => {
    expect(selectBuiltInAgentEnabled({})).toBe(true)
  })

  it('is enabled when explicitly true', () => {
    expect(selectBuiltInAgentEnabled({ builtInAgentEnabled: true })).toBe(true)
  })

  it('is disabled only when explicitly false', () => {
    expect(selectBuiltInAgentEnabled({ builtInAgentEnabled: false })).toBe(false)
  })
})

describe('selectAllowCustomAgents', () => {
  it('defaults to allowed when the flag is absent', () => {
    expect(selectAllowCustomAgents({})).toBe(true)
  })

  it('is forbidden only when explicitly false', () => {
    expect(selectAllowCustomAgents({ allowCustomAgents: false })).toBe(false)
  })
})

describe('optional server capabilities', () => {
  const restricted = { builtInAgentEnabled: false, allowCustomAgents: false, minimalMode: true }

  it('keeps the local agent and settings available until an optional server is authenticated', () => {
    expect(selectBuiltInAgentEnabled(restricted, true)).toBe(true)
    expect(selectAllowCustomAgents(restricted, true)).toBe(true)
    expect(selectMinimalMode(restricted, true)).toBe(false)
  })

  it('preserves deployment restrictions for authenticated and managed installations', () => {
    expect(selectBuiltInAgentEnabled(restricted, false)).toBe(false)
    expect(selectAllowCustomAgents(restricted, false)).toBe(false)
    expect(selectMinimalMode(restricted, false)).toBe(true)
  })
})

describe('selectBrandLogo', () => {
  it('is null when the light URL is unset', () => {
    expect(selectBrandLogo({})).toBeNull()
    expect(selectBrandLogo({ brandLogoDarkUrl: 'https://example.com/dark.svg' })).toBeNull()
  })

  it('falls back to the light URL for dark, and carries the alt text', () => {
    const light = 'https://example.com/logo.svg'
    expect(selectBrandLogo({ brandLogoUrl: light })).toEqual({ light, dark: light, alt: '' })
    expect(
      selectBrandLogo({ brandLogoUrl: light, brandLogoDarkUrl: 'data:image/png;base64,AA==', brandLogoAlt: 'Example' }),
    ).toEqual({
      light,
      dark: 'data:image/png;base64,AA==',
      alt: 'Example',
    })
  })
})

describe('selectDebugTranscriptsEnabled', () => {
  it('defaults to disabled when the server flag is absent', () => {
    expect(selectDebugTranscriptsEnabled({})).toBe(false)
  })

  it('is enabled only when the server explicitly accepts uploads', () => {
    expect(selectDebugTranscriptsEnabled({ debugTranscriptsEnabled: true })).toBe(true)
    expect(selectDebugTranscriptsEnabled({ debugTranscriptsEnabled: false })).toBe(false)
  })
})

describe('selectConfigSettled', () => {
  it('is false for an empty config that has not loaded', () => {
    expect(selectConfigSettled({ config: {}, configLoaded: false })).toBe(false)
  })

  it('is true for a persisted config before the fetch answers', () => {
    expect(selectConfigSettled({ config: { minimalMode: false }, configLoaded: false })).toBe(true)
  })

  it('is true once the fetch has answered, even with an empty config', () => {
    expect(selectConfigSettled({ config: {}, configLoaded: true })).toBe(true)
  })
})
