/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { I18nProvider } from '@lingui/react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { ComponentProps } from 'react'

import { i18n } from '@/i18n'
import type { ProviderConnection } from '@/providers/types'
import { getClock } from '@/testing-library'
import type { McpServer } from '@/types'
import { ConnectionsList } from './connections-list'
import type { Integration } from './types'
import { memoryMcpProviders } from '@/memory/providers'

const thunderbolt: Integration = {
  id: 'thunderbolt',
  name: 'Thunderbolt',
  provider: 'thunderbolt-pro',
  connectLabel: 'Get Pro',
  icon: null,
  isEnabled: true,
  isConnected: true,
}

const provider: ProviderConnection = {
  id: 'provider-1',
  provider: 'otari',
  name: 'Work Otari',
  authMethod: 'oauth',
  url: 'https://otari.example/api/v1',
  enabled: 1,
  connected: true,
  createdAt: '2026-11-05T12:00:00Z',
  updatedAt: '2026-11-05T12:00:00Z',
  deletedAt: null,
  userId: null,
}

const server: McpServer = {
  id: 'server-1',
  name: 'Team tools',
  type: 'http',
  url: 'https://tools.example/mcp',
  command: null,
  args: null,
  enabled: 1,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
  userId: null,
}

const renderList = (overrides: Partial<ComponentProps<typeof ConnectionsList>> = {}) => {
  const props: ComponentProps<typeof ConnectionsList> = {
    aiProviders: [],
    areProvidersReady: true,
    onToggleProvider: mock(() => {}),
    isProviderTogglePending: false,
    providerError: null,
    onSelectProvider: mock(() => {}),
    onEditProvider: mock(() => {}),
    onRemoveProvider: mock(() => {}),
    onRemoveIntegration: mock(() => {}),
    integrations: [],
    areIntegrationsReady: true,
    servers: [],
    areServersReady: true,
    serverStatus: () => 'error',
    activeKey: null,
    onAdd: mock(() => {}),
    onSelectIntegration: mock(() => {}),
    onSelectServer: mock(() => {}),
    onToggleIntegration: mock(() => {}),
    onToggleServer: mock(() => {}),
    onEditServer: mock(() => {}),
    onDeleteServer: mock(() => {}),
    ...overrides,
  }
  const view = render(
    <I18nProvider i18n={i18n}>
      <ConnectionsList {...props} />
    </I18nProvider>,
  )
  return { ...view, props }
}

afterEach(cleanup)

describe('ConnectionsList empty state', () => {
  it('offers the general add flow only when all connection sources are loaded and empty', () => {
    const { props } = renderList()
    expect(screen.getByRole('heading', { name: 'No connections yet' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    expect(props.onAdd).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Add your first server')).not.toBeInTheDocument()
  })

  it.each(['areProvidersReady', 'areIntegrationsReady', 'areServersReady'] as const)(
    'waits for %s before showing an empty state',
    (ready) => {
      renderList({ [ready]: false })
      expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Add connection' })).not.toBeInTheDocument()
      expect(screen.queryByText('No matching connections.')).not.toBeInTheDocument()
    },
  )

  it.each([
    { isEnabled: true, isConnected: true },
    { isEnabled: false, isConnected: true },
    { isEnabled: false, isConnected: false },
  ])('treats a Thunderbolt-only list as populated (%j)', (state) => {
    renderList({ integrations: [{ ...thunderbolt, ...state }] })
    expect(screen.getByRole('button', { name: 'Open Thunderbolt' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
    expect(screen.queryByText('Add your first server')).not.toBeInTheDocument()
  })

  it.each([
    { enabled: 1, connected: true },
    { enabled: 0, connected: true },
    { enabled: 1, connected: false },
  ])('treats a provider-only list as populated (%j)', (state) => {
    renderList({ aiProviders: [{ ...provider, ...state }] })
    expect(screen.getByRole('button', { name: 'Open Work Otari' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
    expect(screen.queryByText('Add your first server')).not.toBeInTheDocument()
  })

  it.each([
    { enabled: 1, connected: true, checked: true },
    { enabled: 0, connected: true, checked: false },
    { enabled: 1, connected: false, checked: false },
    { enabled: 0, connected: false, checked: false },
  ])('shows a provider switch on only when it is usable on this device (%j)', ({ checked, ...state }) => {
    renderList({ aiProviders: [{ ...provider, ...state }] })
    const name = checked ? 'Disable Work Otari' : 'Enable Work Otari'
    expect(screen.getByRole('switch', { name })).toHaveAttribute('aria-checked', String(checked))
  })

  it.each([0, 1])('treats an MCP-only list as populated even when disconnected (enabled: %i)', (enabled) => {
    renderList({ servers: [{ ...server, enabled }] })
    expect(screen.getByRole('button', { name: 'Open Team tools' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
    expect(screen.queryByText('Add your first server')).not.toBeInTheDocument()
  })

  it.each(memoryMcpProviders)('shows the $name logo for its endpoint even when the connection is renamed', (memory) => {
    renderList({ servers: [{ ...server, name: 'My memory account', url: memory.url }] })
    const row = screen.getByRole('button', { name: 'Open My memory account' })
    const image = row.querySelector('img')
    expect(image?.getAttribute('src')).toContain(memory.id)
    expect(image).toHaveAttribute('alt', '')
    expect(screen.getByRole('switch', { name: 'Disable My memory account' })).toBeEnabled()
  })

  it('keeps the search no-matches state distinct from an empty list', async () => {
    renderList({ integrations: [thunderbolt] })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.change(screen.getByPlaceholderText('Search connections'), { target: { value: 'no such connection' } })
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.getByText('No matching connections.')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add connection' })).not.toBeInTheDocument()
  })
})

describe('ConnectionsList emptied while searching', () => {
  it('keeps the search box and create action when the last connection goes with a search active', async () => {
    const { props, rerender } = renderList({ servers: [server] })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.change(screen.getByPlaceholderText('Search connections'), { target: { value: 'team' } })
    await act(async () => {
      await getClock().runAllAsync()
    })
    rerender(
      <I18nProvider i18n={i18n}>
        <ConnectionsList {...props} servers={[]} />
      </I18nProvider>,
    )
    expect(screen.getByText('No matching connections.')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Search connections')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New Connection' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
  })
})

describe('ConnectionsList org servers', () => {
  const orgServer = {
    id: 'org-1',
    name: 'Company docs',
    type: 'http' as const,
    url: 'https://docs.example/mcp',
    enabled: 1,
  }

  it('shows an org server read-only: its label, no switch and no menu', () => {
    const { props } = renderList({ servers: [server], orgServers: [orgServer] })
    const row = screen.getByRole('button', { name: 'Open Company docs' })
    expect(screen.getByText('Organization')).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Disable Company docs' })).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Disable Team tools' })).toBeInTheDocument()
    fireEvent.contextMenu(row)
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
    fireEvent.click(row)
    expect(props.onSelectServer).toHaveBeenCalledWith('org-1')
  })

  it('finds an org server by search', async () => {
    renderList({ servers: [server], orgServers: [orgServer] })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.change(screen.getByPlaceholderText('Search connections'), { target: { value: 'company' } })
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.getByRole('button', { name: 'Open Company docs' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open Team tools' })).not.toBeInTheDocument()
  })

  it('waits for the org servers before showing an empty state', () => {
    renderList({ areOrgServersReady: false })
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
  })

  it('treats a list with only org servers as populated', () => {
    renderList({ orgServers: [orgServer] })
    expect(screen.getByRole('button', { name: 'Open Company docs' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No connections yet' })).not.toBeInTheDocument()
  })

  it('names provider rows from the definitions it is given, and shows a given empty description', () => {
    renderList({ emptyDescription: 'Add a connection for every member.' })
    expect(screen.getByText('Add a connection for every member.')).toBeInTheDocument()
    cleanup()
    renderList({
      aiProviders: [{ id: 'fw', provider: 'fireworks', name: 'Prod', enabled: 1, connected: true }],
      definitions: [{ id: 'fireworks', name: 'Fireworks', capabilities: ['models'], oauth: false, requiresUrl: false }],
    })
    expect(screen.getByRole('button', { name: 'Open Prod' })).toBeInTheDocument()
  })

  it('shows no description for null, and offers only the empty state button to create', () => {
    renderList({ emptyDescription: null })
    expect(screen.queryByText(/Connect providers, accounts/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New Connection' })).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText('Search connections')).not.toBeInTheDocument()
  })

  it('shows a given load error beside the rows it could not load', () => {
    renderList({ loadError: <div role="alert">Couldn't load this list</div> })
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list")
  })
})
