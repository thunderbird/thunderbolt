/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { finishDetailPanelClose } from '@/test-utils/detail-panel'
import type { OrgMcpServer, OrgProviderConnection } from '@shared/org-connections'
import { focusManager } from '@tanstack/react-query'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, type FakeRequest, flush } from '../../test-utils'
import { OrgConnectionsPage } from './org-connections-page'

const timestamp = '2026-11-30T12:00:00.000Z'
const key = 'sk-test-admin-page-0123'

const openAi: OrgProviderConnection = {
  id: 'conn-1',
  provider: 'openai',
  name: 'OpenAI prod',
  url: 'https://api.openai.com/v1',
  origin: 'admin',
  enabled: true,
  credential: { set: true, last4: '0123' },
  createdAt: timestamp,
  updatedAt: timestamp,
}

const docs: OrgMcpServer = {
  id: 'mcp-1',
  name: 'Docs',
  type: 'http',
  url: 'https://docs.example.com/mcp',
  enabled: true,
  credential: { set: false },
  createdAt: timestamp,
  updatedAt: timestamp,
}

const created: OrgProviderConnection = {
  ...openAi,
  id: 'conn-2',
  name: 'OpenAI',
  credential: { set: true, last4: '0123' },
}

/**
 * A fake backend with one connection and one server, plus the connection a create adds; writes
 * answer with the row they change.
 */
const backend = (request: FakeRequest, connections: OrgProviderConnection[] = [openAi]) => {
  if (request.method === 'GET' && request.path === 'admin/org-connections') {
    return { body: { items: connections } }
  }
  if (request.method === 'GET' && request.path === 'admin/org-mcp-servers') {
    return { body: { items: [docs] } }
  }
  if (request.path === 'admin/org-mcp-servers/test') {
    return { body: { ok: true, tools: ['echo'] } }
  }
  if (request.method === 'DELETE') {
    return { status: 204 }
  }
  if (request.method === 'POST' && request.path === 'admin/org-connections') {
    connections.push(created)
    return { body: created }
  }
  if (request.path.startsWith('admin/org-connections/')) {
    return { body: { ...openAi, ...(request.body as object), enabled: false } }
  }
  return { body: { ...docs, ...(request.body as object) } }
}

const writes = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET')

const renderPage = async () => {
  const connections = [openAi]
  const harness = createAdminTestHarness((request) => backend(request, connections))
  render(<OrgConnectionsPage />, { wrapper: harness.wrapper })
  await flush()
  return harness
}

const chooseMenuItem = async (name: string) => {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
  fireEvent.click(await screen.findByRole('menuitem', { name }))
  await flush()
}

describe('OrgConnectionsPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lists connections and MCP servers, each with a switch and a menu', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { name: 'Connections' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open OpenAI prod' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Disable OpenAI prod' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Disable Docs' })).toBeInTheDocument()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Docs' }))
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.queryByText('Organization')).not.toBeInTheDocument()
  })

  it('shows an error state with Try again when the connections cannot load', async () => {
    const harness = createAdminTestHarness(() => {
      throw new TypeError('Failed to fetch')
    })
    render(<OrgConnectionsPage />, { wrapper: harness.wrapper })
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list")
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('offers the five providers and an MCP server, with no type filter', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'New Connection' }))
    await flush()
    for (const name of ['OpenAI Models', 'Anthropic Models', 'OpenRouter Models', 'Fireworks Models']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'OpenAI-compatible model provider' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'MCP server' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Tinfoil Models and search' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Exa Search' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Filter by type' })).not.toBeInTheDocument()
  })

  it('creates a connection with its key, then shows only the last 4', async () => {
    const harness = await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'New Connection' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI Models' }))
    await flush()
    expect(screen.queryByText('Continue with ChatGPT')).not.toBeInTheDocument()
    expect(screen.queryByText('Use API Key instead')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } })
    fireEvent.click(screen.getByRole('button', { name: 'Save connection' }))
    await flush()

    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: 'admin/org-connections',
        body: { provider: 'openai', name: 'OpenAI', apiKey: key },
      }),
    ])
    // The new connection's view: its last 4, and the key itself nowhere.
    expect(screen.getByText('Key ending in ••••0123')).toBeInTheDocument()
    expect(screen.queryByDisplayValue(key)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain(key)
  })

  it('keeps the key and URL help behind info icons in the create forms', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'New Connection' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI Models' }))
    await flush()
    const keyHelp = 'Stored on the server and sent only to this URL. Members never see it.'
    expect(screen.queryByText(keyHelp)).not.toBeInTheDocument()
    fireEvent.focus(screen.getByRole('button', { name: 'What is this for?' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(keyHelp)

    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'MCP server' }))
    await flush()
    const urlHelp = /An HTTPS URL\. With a key, members reach it only through .+\./
    expect(screen.queryByText(urlHelp)).not.toBeInTheDocument()
    fireEvent.focus(screen.getByRole('button', { name: 'What is this for?' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(urlHelp)
  })

  it('goes back from a create form to the picker', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'New Connection' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'MCP server' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    await flush()
    expect(screen.getByRole('button', { name: 'OpenAI Models' })).toBeInTheDocument()
  })

  it('turns a connection off from its switch', async () => {
    const harness = await renderPage()
    fireEvent.click(screen.getByRole('switch', { name: 'Disable OpenAI prod' }))
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({ method: 'PATCH', path: 'admin/org-connections/conn-1', body: { enabled: false } }),
    ])
  })

  it('removes an MCP server after a confirm', async () => {
    const harness = await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Open Docs' }))
    await flush()
    expect(screen.getByText('Connected')).toBeInTheDocument()
    expect(screen.getByText('Available Tools')).toBeInTheDocument()
    await chooseMenuItem('Delete')
    expect(screen.getByText('Members lose it on their next refresh.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await flush()
    expect(writes(harness.requests).map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST admin/org-mcp-servers/test',
      'DELETE admin/org-mcp-servers/mcp-1',
    ])
  })

  it('asks before a dirty create form goes back to the picker', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'New Connection' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'MCP server' }))
    await flush()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    await flush()
    expect(screen.getByText('Leave without creating?')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'OpenAI Models' })).not.toBeInTheDocument()
  })
})

describe('OrgConnectionsPage with keyed rows', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  const keyedCustom: OrgProviderConnection = {
    ...openAi,
    id: 'conn-custom',
    provider: 'custom',
    name: 'Local',
    url: 'https://models.example.com/v1',
  }
  const keyedDocs: OrgMcpServer = { ...docs, id: 'mcp-keyed', name: 'Wiki', credential: { set: true, last4: 'WXYZ' } }

  /** A backend whose rows change as the page edits them, each change a new `updatedAt`. */
  const renderKeyed = async (
    mcpTest: () => { status?: number; body?: unknown } = () => ({ body: { ok: true, tools: ['echo'] } }),
  ) => {
    const connections = [keyedCustom]
    const harness = createAdminTestHarness((request) => {
      if (request.method === 'GET' && request.path === 'admin/org-connections') {
        return { body: { items: connections } }
      }
      if (request.method === 'GET' && request.path === 'admin/org-mcp-servers') {
        return { body: { items: [keyedDocs] } }
      }
      if (request.path === 'admin/org-connections/test') {
        return { body: { ok: true } }
      }
      if (request.path === 'admin/org-mcp-servers/test') {
        return mcpTest()
      }
      if (request.method === 'PATCH' && request.path === 'admin/org-connections/conn-custom') {
        connections[0] = { ...connections[0], credential: { set: false }, updatedAt: '2026-11-30T13:00:00.000Z' }
        return { body: connections[0] }
      }
      return { status: 204 }
    })
    render(<OrgConnectionsPage />, { wrapper: harness.wrapper })
    await flush()
    return harness
  }

  it('words the remove confirm by what the row is', async () => {
    await renderKeyed()
    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    await chooseMenuItem('Delete')
    expect(
      screen.getByText("Members can't use it from their next request, and its key is deleted."),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Local' }))
    await flush()
    await chooseMenuItem('Remove')
    expect(screen.getByText('Members lose it on their next refresh, and its key is deleted.')).toBeInTheDocument()
  })

  it('drops a test result once the key it tested is removed', async () => {
    await renderKeyed()
    fireEvent.click(screen.getByRole('button', { name: 'Open Local' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await flush()
    expect(screen.getByText('Reached the server')).toBeInTheDocument()
    await chooseMenuItem('Remove key')
    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }))
    await flush()
    expect(screen.getByText('No key')).toBeInTheDocument()
    expect(screen.queryByText('Reached the server')).not.toBeInTheDocument()
  })

  it('tests a saved server once, not again when the window regains focus', async () => {
    const harness = await renderKeyed()
    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    focusManager.setFocused(false)
    focusManager.setFocused(true)
    await flush()
    focusManager.setFocused(undefined)
    expect(harness.requests.filter(({ path }) => path === 'admin/org-mcp-servers/test')).toHaveLength(1)
  })

  const rowDot = (name: string) =>
    screen
      .getByRole('button', { name: `Open ${name}` })
      .closest('li')
      ?.querySelector('span.rounded-full')

  it("shows the panel's test result on the server's row, and tests again when the panel reopens", async () => {
    const harness = await renderKeyed()
    const tests = () => harness.requests.filter(({ path }) => path === 'admin/org-mcp-servers/test')
    expect(tests()).toHaveLength(0)
    expect(rowDot('Wiki')).toHaveClass('bg-muted-foreground/30')

    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    expect(screen.getByText('Connected')).toBeInTheDocument()
    expect(rowDot('Wiki')).toHaveClass('bg-success')

    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    finishDetailPanelClose()
    await flush()
    expect(rowDot('Wiki')).toHaveClass('bg-success')
    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    expect(tests()).toHaveLength(2)
  })

  it("shows a failed test on the server's row as the panel does", async () => {
    await renderKeyed(() => ({ body: { ok: false, reason: 'unauthorized' } }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    expect(screen.getByText('Connection error')).toBeInTheDocument()
    expect(rowDot('Wiki')).toHaveClass('bg-destructive')
  })
})
