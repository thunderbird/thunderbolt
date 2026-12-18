/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { I18nProvider } from '@lingui/react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { i18n } from '@/i18n'
import { clearAuthToken, setAuthToken } from '@/lib/auth-token'
import * as platform from '@/lib/platform'
import type { ProviderType } from '@/providers/types'
import { memoryProvidersUnavailableMessage } from '@/settings/memory-connections/use-memory-providers-unavailable'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { NewConnectionPicker } from './new-connection-picker'
import { memoryMcpProviders } from '@/memory/providers'

afterEach(() => {
  cleanup()
  mock.restore()
})

test('memory-only picker exposes the four MCP providers and preserves selection', () => {
  const onMemoryProvider = mock((_id: string) => {})
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker memoryOnly onProvider={() => {}} onMemoryProvider={onMemoryProvider} />
    </I18nProvider>,
  )
  expect(screen.getAllByRole('button')).toHaveLength(4)
  expect(screen.queryByRole('button', { name: 'MCP server' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'OpenAI Models' })).toBeNull()
  for (const provider of memoryMcpProviders) {
    const image = screen.getByRole('button', { name: `${provider.name} Memory` }).querySelector('img')
    expect(image).toHaveAttribute('alt', '')
    expect(image?.getAttribute('src')).toContain(provider.id)
  }
  fireEvent.click(screen.getByRole('button', { name: 'Supermemory Memory' }))
  expect(onMemoryProvider).toHaveBeenCalledWith('supermemory')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'hindsight' } })
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Hindsight Cloud Memory' })).toBeVisible()
})

const server = 'https://cloud.example/v1'
const renderPicker = () =>
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker onProvider={() => {}} onMcp={() => {}} />
    </I18nProvider>,
  )
/** Assert the memory entries' state and that the note describes them exactly when they are blocked. */
const expectMemoryBlocked = (blocked: boolean) => {
  const note = screen.queryByText(i18n._(memoryProvidersUnavailableMessage))
  expect(note !== null).toBe(blocked)
  for (const provider of memoryMcpProviders) {
    const button = screen.getByRole('button', { name: `${provider.name} Memory` })
    expect(button.hasAttribute('disabled')).toBe(blocked)
    expect(button.getAttribute('aria-describedby')).toBe(note?.id ?? null)
  }
  expect(screen.getByRole('button', { name: 'MCP server' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Tinfoil Models and search' })).toBeEnabled()
}

test.each([
  { mode: 'the web app without a server', cloudUrl: '', localMode: true, tauri: false, blocked: true },
  { mode: 'the web app signed out of its server', cloudUrl: server, localMode: true, tauri: false, blocked: true },
  { mode: 'the web app with a server', cloudUrl: server, localMode: false, tauri: false, blocked: false },
  { mode: 'the desktop app without a server', cloudUrl: '', localMode: true, tauri: true, blocked: false },
])('memory providers are blocked only in $mode', ({ cloudUrl, localMode, tauri, blocked }) => {
  useLocalSettingsStore.setState({ cloudUrl, localMode })
  spyOn(platform, 'isTauri').mockReturnValue(tauri)
  renderPicker()
  expectMemoryBlocked(blocked)
})

test('memory providers unlock once the local user signs in to the selected server', () => {
  clearAuthToken()
  useLocalSettingsStore.setState({ cloudUrl: server, localMode: true })
  spyOn(platform, 'isTauri').mockReturnValue(false)
  renderPicker()
  expectMemoryBlocked(true)
  act(() => setAuthToken('session-token'))
  expectMemoryBlocked(false)
  act(() => clearAuthToken())
})

test.each([undefined, 'models', 'search'] as const)('hides Otari by default in the %s picker', (capability) => {
  const picker = (enabled = false) => (
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker capability={capability} otariEnabled={enabled} onProvider={() => {}} />
    </I18nProvider>
  )
  const view = render(picker())
  expect(screen.queryByRole('button', { name: 'Otari Models and search' })).toBeNull()
  view.rerender(picker(true))
  expect(screen.getByRole('button', { name: 'Otari Models and search' })).toBeVisible()
  view.rerender(picker())
  expect(screen.queryByRole('button', { name: 'Otari Models and search' })).toBeNull()
})

test('describes both capabilities for Otari and Tinfoil while preserving provider selection', () => {
  const onProvider = mock((_provider: ProviderType) => {})
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker otariEnabled onProvider={onProvider} onMcp={() => {}} />
    </I18nProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Otari Models and search' }))
  expect(onProvider).toHaveBeenCalledWith('otari')
  expect(screen.getByRole('button', { name: 'Tinfoil Models and search' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'OpenAI Models' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Exa Search' })).toBeInTheDocument()
})

test('pins generic connections before alphabetical provider choices', () => {
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker otariEnabled onProvider={() => {}} onMcp={() => {}} />
    </I18nProvider>,
  )
  const [mcp, custom, ...buttons] = screen
    .getAllByRole('button')
    .filter((button) => button.getAttribute('aria-label') !== 'Filter by type')
  expect(mcp).toHaveTextContent('MCP server')
  expect(custom).toHaveTextContent('OpenAI-compatible model provider')
  const genericGroup = mcp.closest('[data-slot="settings-group"]')
  expect(custom.closest('[data-slot="settings-group"]')).toBe(genericGroup)
  expect(buttons[0].closest('[data-slot="settings-group"]')).not.toBe(genericGroup)
  expect(buttons.map((button) => button.textContent)).toEqual(
    [...buttons]
      .map((button) => button.textContent)
      .sort((a, b) => a!.localeCompare(b!, i18n.locale, { sensitivity: 'base' })),
  )
})

test('filters all connection groups and restores them when the search is cleared', () => {
  const onProvider = mock((_provider: ProviderType) => {})
  const onMcp = mock(() => {})
  const onIntegration = mock((_id: string) => {})
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker
        otariEnabled
        onProvider={onProvider}
        onMcp={onMcp}
        onIntegration={onIntegration}
        integrations={[
          {
            id: 'google',
            name: 'Google',
            provider: 'google',
            icon: null,
            connectLabel: 'Connect',
            isEnabled: false,
            isConnected: false,
          },
        ]}
      />
    </I18nProvider>,
  )
  const search = screen.getByRole('searchbox', { name: 'Search connections' })
  expect(search).toHaveFocus()
  fireEvent.change(search, { target: { value: '  OTARI  ' } })
  expect(screen.getAllByRole('button')).toHaveLength(2)
  expect(screen.queryByRole('separator')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Otari Models and search' }))
  expect(onProvider).toHaveBeenCalledWith('otari')
  fireEvent.change(search, { target: { value: 'compatible' } })
  expect(screen.queryByRole('separator')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'OpenAI-compatible model provider' }))
  expect(onProvider).toHaveBeenCalledWith('custom')
  fireEvent.change(search, { target: { value: 'mcp' } })
  fireEvent.click(screen.getByRole('button', { name: 'MCP server' }))
  expect(onMcp).toHaveBeenCalledTimes(1)
  fireEvent.change(search, { target: { value: 'google' } })
  fireEvent.click(screen.getByRole('button', { name: 'Google Productivity' }))
  expect(onIntegration).toHaveBeenCalledWith('google')
  fireEvent.change(search, { target: { value: 'no matching provider' } })
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(screen.getByRole('status')).toHaveTextContent('No connections found.')
  fireEvent.change(search, { target: { value: '' } })
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'MCP server' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Otari Models and search' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Google Productivity' })).toBeInTheDocument()
})

test('searches within the supported capability instead of exposing unrelated connections', () => {
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker otariEnabled capability="search" onProvider={() => {}} />
    </I18nProvider>,
  )
  const search = screen.getByRole('searchbox', { name: 'Search connections' })
  fireEvent.change(search, { target: { value: 'models' } })
  expect(screen.getAllByRole('button')).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Tinfoil Models and search' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Otari Models and search' })).toBeInTheDocument()
  fireEvent.change(search, { target: { value: 'OpenAI' } })
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('No connections found.')
})

test('combines type checkboxes with search and restores all types when cleared', () => {
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker
        otariEnabled
        onProvider={() => {}}
        onMcp={() => {}}
        integrations={['google', 'microsoft'].map((provider) => ({
          id: provider,
          provider: provider as 'google' | 'microsoft',
          name: provider === 'google' ? 'Google' : 'Microsoft',
          icon: null,
          connectLabel: 'Connect',
          isEnabled: false,
          isConnected: false,
        }))}
      />
    </I18nProvider>,
  )
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Filter by type' }), { button: 0 })
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Productivity' }))
  // Radix makes the background inert while its menu is open.
  expect(screen.getByRole('menuitemcheckbox', { name: 'Productivity' })).toHaveAttribute('aria-checked', 'true')
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.getByRole('button', { name: 'Google Productivity' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Microsoft Productivity' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Exa Search' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'OpenAI-compatible model provider' })).toBeNull()
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Filter by type' }), { button: 0 })
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Search' }))
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.getByRole('button', { name: 'Exa Search' })).toBeVisible()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'microsoft' } })
  expect(screen.getByRole('button', { name: 'Microsoft Productivity' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Google Productivity' })).toBeNull()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Filter by type' }), { button: 0 })
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Search' }))
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Productivity' }))
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.getByRole('button', { name: 'OpenAI Models' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'OpenAI-compatible model provider' })).toBeVisible()
})

test('offers only the definitions it is given, and hides the filter with a single type', () => {
  const onProvider = mock((_provider: 'fireworks' | 'custom') => {})
  render(
    <I18nProvider i18n={i18n}>
      <NewConnectionPicker
        definitions={[
          { id: 'fireworks', name: 'Fireworks', capabilities: ['models'], oauth: false, requiresUrl: false },
          { id: 'custom', name: 'OpenAI-compatible', capabilities: ['models'], oauth: false, requiresUrl: true },
        ]}
        filterTypes={['models']}
        onProvider={onProvider}
        onMcp={() => {}}
      />
    </I18nProvider>,
  )
  expect(screen.queryByRole('button', { name: 'Filter by type' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Tinfoil Models and search' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Fireworks Models' }))
  fireEvent.click(screen.getByRole('button', { name: 'OpenAI-compatible model provider' }))
  expect(onProvider.mock.calls).toEqual([['fireworks'], ['custom']])
})
