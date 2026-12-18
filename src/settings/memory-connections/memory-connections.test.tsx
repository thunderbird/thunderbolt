/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import type { ReactNode } from 'react'
import { CreateItemProvider } from '@/components/create-item/context'
import { createMcpServer } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { mcpServersTable } from '@/db/tables'
import { useMcpSync } from '@/hooks/use-mcp-sync'
import { bindMcpClientEndpoint, getDialedMcpClients } from '@/lib/mcp-client-identity'
import { MCPProvider, useMCP, type MCPClient } from '@/lib/mcp-provider'
import { getSelectedMemoryConnectionId } from '@/memory/access'
import { i18n } from '@/i18n'
import * as platform from '@/lib/platform'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { memoryProvidersUnavailableMessage } from './use-memory-providers-unavailable'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { MemoryConnections } from './memory-connections'
import { HttpClientProvider } from '@/contexts'
import { createMockHttpClient } from '@/test-utils/http-client'

beforeAll(setupTestDatabase)
beforeEach(resetTestDatabase)
afterAll(teardownTestDatabase)
afterEach(() => {
  cleanup()
  mock.restore()
})

const noConnection = (): Promise<MCPClient> => new Promise(() => {})
const wrapperFor =
  (createClient: (serverId: string) => Promise<MCPClient>) =>
  ({ children }: { children: ReactNode }) => (
    <CreateItemProvider>
      <HttpClientProvider httpClient={createMockHttpClient()}>
        <MCPProvider createClient={createClient}>{children}</MCPProvider>
      </HttpClientProvider>
    </CreateItemProvider>
  )
const Wrapper = wrapperFor(noConnection)
const builtinMemory = { content: '', isLoading: false, onView: () => {}, onEdit: () => {} }
const McpSync = () => {
  useMcpSync()
  return null
}
const LiveCount = () => {
  const { servers } = useMCP()
  return <p>{servers.filter((server) => server.isConnected).length} live clients</p>
}

test('lists shared MCP records alongside built-in and allows choosing or managing a provider', async () => {
  await createMcpServer(getDb(), {
    id: 'memory-one',
    name: 'Shared work notes',
    url: 'https://mcp.supermemory.ai/mcp',
    type: 'http',
    enabled: 1,
  })
  await createMcpServer(getDb(), {
    id: 'unrelated',
    name: 'Mem0',
    url: 'https://unrelated.example/mcp',
    type: 'http',
    enabled: 1,
  })
  const select = mock(() => {})
  const add = mock(() => {})
  const manage = mock((_mcpServerId: string) => {})
  renderWithReactivity(
    <MemoryConnections
      selectedProvider="builtin"
      onSelect={select}
      onAdd={add}
      onManage={manage}
      builtinMemory={{
        content: 'Keep the saved preview',
        isLoading: false,
        onView: mock(() => {}),
        onEdit: mock(() => {}),
      }}
    />,
    { tables: ['mcp_servers'], wrapper: Wrapper },
  )
  await waitForElement(() => screen.queryByText('Shared work notes'))
  expect(screen.getByText('Not connected')).toBeVisible()
  expect(screen.getByRole('radio', { name: 'Built-in' })).toBeChecked()
  fireEvent.click(screen.getByRole('radio', { name: 'Shared work notes' }))
  expect(select).toHaveBeenCalledWith('mcp:https://mcp.supermemory.ai/mcp')
  expect(screen.queryByRole('button', { name: 'Manage Mem0' })).toBeNull()
  expect(screen.getByText('Shared work notes').closest('label')?.querySelector('img')?.getAttribute('src')).toContain(
    'supermemory',
  )
  expect(screen.queryByText('No connections yet.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Manage Shared work notes' }))
  expect(manage).toHaveBeenCalledWith('memory-one')
  const addButton = screen.getByRole('button', { name: 'Add connection' })
  expect(addButton).toBeEnabled()
  expect(addButton.textContent).toBe('')
  expect(addButton).toHaveAttribute('title', 'Add connection')
  fireEvent.click(addButton)
  expect(add).toHaveBeenCalledTimes(1)
})

test('shows one card per address with the connection the chat uses for it', async () => {
  const url = 'https://api.hindsight.vectorize.io/mcp/work-notes/'
  const unsetUrl = 'https://api.hindsight.vectorize.io/mcp/unset/'
  await getDb()
    .insert(mcpServersTable)
    .values([
      {
        id: 'older',
        name: 'Older notes',
        url: url.replace(/\/$/, ''),
        type: 'http',
        enabled: 1,
        createdAt: '2026-12-01 10:00:00',
      },
      { id: 'newer', name: 'Newer notes', url, type: 'http', enabled: 1, createdAt: '2026-12-01 11:00:00' },
      { id: 'unset', name: 'Unset notes', url: unsetUrl, type: 'http', enabled: null },
    ])
  // The older client still talks to the address it had before an edit; the provider keeps the first binding.
  const older: MCPClient = { tools: async () => ({}), close: () => {} }
  bindMcpClientEndpoint(older, 'https://api.hindsight.vectorize.io/mcp/pre-edit/')
  const newer: MCPClient = { tools: async () => ({}), close: () => {} }
  const manageNewer = mock((_mcpServerId: string) => {})
  renderWithReactivity(
    <>
      <McpSync />
      <LiveCount />
      <MemoryConnections
        selectedProvider={`mcp:${url}`}
        onSelect={() => {}}
        builtinMemory={builtinMemory}
        onAdd={() => {}}
        onManage={manageNewer}
      />
    </>,
    {
      tables: ['mcp_servers'],
      wrapper: wrapperFor(async (serverId) => (serverId === 'older' ? older : newer)),
    },
  )
  // Both clients are live, so the card no longer depends on which one connected first.
  expect(await waitForElement(() => screen.queryByText('2 live clients'))).not.toBeNull()
  expect(screen.getAllByRole('radio')).toHaveLength(3)
  expect(screen.getByRole('radio', { name: 'Newer notes' })).toBeChecked()
  expect(screen.queryByText('Older notes')).toBeNull()
  expect(screen.getByText('Unset notes').closest('label')).toHaveTextContent('Disabled')
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Manage Newer notes' }))
  expect(manageNewer).toHaveBeenCalledWith('newer')
  const live = getDialedMcpClients([
    { id: 'older', url: url.replace(/\/$/, ''), client: older },
    { id: 'newer', url, client: newer },
  ])
  expect(await getSelectedMemoryConnectionId(getDb(), `mcp:${url}`, live)).toBe('newer')
})

test('reports a provider chosen on another device that has no connection here', async () => {
  await createMcpServer(getDb(), {
    id: 'other-bank',
    name: 'Other bank',
    url: 'https://api.hindsight.vectorize.io/mcp/other-bank/',
    type: 'http',
    enabled: 1,
  })
  renderWithReactivity(
    <MemoryConnections
      selectedProvider="mcp:https://api.hindsight.vectorize.io/mcp/work-notes/"
      onSelect={() => {}}
      builtinMemory={builtinMemory}
      onAdd={() => {}}
      onManage={() => {}}
    />,
    { tables: ['mcp_servers'], wrapper: Wrapper },
  )
  await waitForElement(() => screen.queryByText('Other bank'))
  expect(screen.getByRole('radio', { name: 'Other bank' })).not.toBeChecked()
  expect(screen.getByRole('radio', { name: 'Built-in' })).not.toBeChecked()
  expect(screen.getByRole('status')).toHaveTextContent(
    'The selected provider is not connected on this device. Add it with + to use memory here.',
  )
})

test.each([
  { mode: 'the web app without a server', tauri: false, blocked: true },
  { mode: 'the desktop app without a server', tauri: true, blocked: false },
])('provider cards and + are blocked only in $mode while Built-in stays selectable', async ({ tauri, blocked }) => {
  useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })
  spyOn(platform, 'isTauri').mockReturnValue(tauri)
  await createMcpServer(getDb(), { id: 'mem0', name: 'Mem0', url: 'https://mcp.mem0.ai/mcp', type: 'http', enabled: 1 })
  const select = mock(() => {})
  renderWithReactivity(
    <MemoryConnections
      selectedProvider="mcp:https://mcp.mem0.ai/mcp"
      onSelect={select}
      builtinMemory={builtinMemory}
      onAdd={() => {}}
      onManage={() => {}}
    />,
    { tables: ['mcp_servers'], wrapper: Wrapper },
  )
  await waitForElement(() => screen.queryByText('Mem0'))
  const note = screen.queryByText(i18n._(memoryProvidersUnavailableMessage))
  expect(note !== null).toBe(blocked)
  const add = screen.getByRole('button', { name: 'Add connection' })
  expect(add.hasAttribute('disabled')).toBe(blocked)
  expect(add.getAttribute('aria-describedby')).toBe(note?.id ?? null)
  expect(screen.getByRole('radiogroup').getAttribute('aria-describedby')).toBe(note?.id ?? null)
  expect(screen.getByRole('radio', { name: 'Mem0' }).hasAttribute('disabled')).toBe(blocked)
  expect(screen.getByRole('button', { name: 'Manage Mem0' }).hasAttribute('disabled')).toBe(blocked)
  // Blocked mode hides the connect prompts, since they point to the disabled + button.
  expect(screen.queryByText('Connect and enable this provider to use memory.') === null).toBe(blocked)
  fireEvent.click(screen.getByRole('radio', { name: 'Built-in' }))
  expect(select).toHaveBeenCalledWith('builtin')
})

test('shows a connection saved without the trailing slash as the selected provider', async () => {
  await createMcpServer(getDb(), { id: 'mem0', name: 'Mem0', url: 'https://mcp.mem0.ai/mcp', type: 'http', enabled: 1 })
  renderWithReactivity(
    <MemoryConnections
      selectedProvider="mcp:https://mcp.mem0.ai/mcp/"
      onSelect={() => {}}
      builtinMemory={builtinMemory}
      onAdd={() => {}}
      onManage={() => {}}
    />,
    { tables: ['mcp_servers'], wrapper: Wrapper },
  )
  await waitForElement(() => screen.queryByText('Mem0'))
  expect(screen.getByRole('radio', { name: 'Mem0' })).toBeChecked()
  expect(screen.queryByText(/not connected on this device/)).toBeNull()
})
