/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import type { OrgMcpServer, OrgProviderConnection, RemovedOrgConnection } from '@shared/org-connections'
import { focusManager } from '@tanstack/react-query'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, type FakeReply, type FakeRequest, flush } from '../../test-utils'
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
  config: {},
  stops: { features: [], models: [] },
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
  if (request.method === 'GET' && request.path === 'admin/org-connections/removed') {
    return { body: { items: [] } }
  }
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
    connections: OrgProviderConnection[] = [keyedCustom],
  ) => {
    const harness = createAdminTestHarness((request) => {
      if (request.method === 'GET' && request.path === 'admin/org-connections/removed') {
        return { body: { items: [] } }
      }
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

  it('drops an open remove-key confirm when the key is replaced behind it, so it never clears the new key', async () => {
    const connections = [keyedCustom]
    const harness = await renderKeyed(undefined, connections)
    fireEvent.click(screen.getByRole('button', { name: 'Open Local' }))
    await flush()
    await chooseMenuItem('Remove key')
    expect(screen.getByText('Requests to this connection go out without a key.')).toBeInTheDocument()

    // Two replacements can land in the same millisecond, so updatedAt alone does not reveal the new key.
    connections[0] = { ...keyedCustom, credential: { set: true, last4: '9876' } }
    await act(() => harness.queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all }))
    await flush()

    expect(screen.getByText('Key ending in ••••9876')).toBeInTheDocument()
    expect(screen.queryByText('Requests to this connection go out without a key.')).not.toBeInTheDocument()
    expect(writes(harness.requests)).toEqual([])
  })

  it('ignores a Remove key click on a confirm that is animating out after the key was replaced', async () => {
    // Radix keeps a closing dialog mounted while its exit animation runs.
    const animations = document.createElement('style')
    animations.textContent =
      '[role="alertdialog"][data-state="open"] { animation-name: enter } [role="alertdialog"][data-state="closed"] { animation-name: exit }'
    document.head.append(animations)
    try {
      const connections = [keyedCustom]
      const harness = await renderKeyed(undefined, connections)
      fireEvent.click(screen.getByRole('button', { name: 'Open Local' }))
      await flush()
      await chooseMenuItem('Remove key')

      connections[0] = {
        ...keyedCustom,
        credential: { set: true, last4: '9876' },
        updatedAt: '2026-12-01T09:00:00.000Z',
      }
      await act(() => harness.queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all }))
      await flush()

      const closing = screen.getByRole('alertdialog', { hidden: true })
      expect(closing).toHaveAttribute('data-state', 'closed')
      fireEvent.click(within(closing).getByRole('button', { name: 'Remove key', hidden: true }))
      await flush()
      expect(writes(harness.requests)).toEqual([])
    } finally {
      animations.remove()
    }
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
    const testRequests = () => harness.requests.filter(({ path }) => path === 'admin/org-mcp-servers/test')
    expect(testRequests()).toHaveLength(0)
    expect(rowDot('Wiki')).toHaveClass('bg-muted-foreground/30')

    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    expect(screen.getByText('Connected')).toBeInTheDocument()
    expect(rowDot('Wiki')).toHaveClass('bg-success')

    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    await flush()
    expect(rowDot('Wiki')).toHaveClass('bg-success')
    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    expect(testRequests()).toHaveLength(2)
  })

  it("shows a failed test on the server's row as the panel does", async () => {
    await renderKeyed(() => ({ body: { ok: false, reason: 'unauthorized' } }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Wiki' }))
    await flush()
    expect(screen.getByText('Connection error')).toBeInTheDocument()
    expect(rowDot('Wiki')).toHaveClass('bg-destructive')
  })
})

describe('OrgConnectionsPage with deployment rows', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  const anthropic: OrgProviderConnection = {
    ...openAi,
    id: 'conn-anthropic',
    provider: 'anthropic',
    name: 'Anthropic',
    url: 'https://api.anthropic.com/',
    origin: 'deployment',
    // Under 12 characters: the API shows no last 4.
    credential: { set: true, last4: null },
    stops: { features: ['hostedAgent'], models: ['Claude Opus 5.5'] },
  }
  const haystack: OrgProviderConnection = {
    ...openAi,
    id: 'conn-haystack',
    provider: 'haystack',
    name: 'Haystack',
    url: 'https://haystack.example.com/',
    origin: 'deployment',
    credential: { set: false },
    config: { workspace: 'docs' },
  }

  let removedRows: RemovedOrgConnection[] = []

  /**
   * A backend holding the two deployment rows and one pipeline; `pipelines` answers the pipelines list and
   * `connections` the connections list.
   */
  const renderDeployment = async (
    pipelines: () => FakeReply | Promise<FakeReply> = () => ({ body: { items: [hr, legal] } }),
    connections: () => OrgProviderConnection[] = () => [anthropic, haystack],
  ) => {
    const harness = createAdminTestHarness((request) => {
      if (request.method === 'GET' && request.path === 'admin/org-connections/removed') {
        return { body: { items: removedRows } }
      }
      if (request.method === 'GET' && request.path === 'admin/org-connections') {
        return { body: { items: connections() } }
      }
      if (request.method === 'GET' && request.path === 'admin/org-mcp-servers') {
        return { body: { items: [] } }
      }
      if (request.method === 'GET' && request.path === 'admin/deployment-agents') {
        return pipelines()
      }
      if (request.path === 'admin/deployment-agents/hr-docs') {
        return { body: { ...hr, ...(request.body as object) } }
      }
      if (request.path === 'admin/org-connections/conn-anthropic') {
        return { body: anthropic }
      }
      return { body: { ok: true } }
    })
    render(<OrgConnectionsPage />, { wrapper: harness.wrapper })
    await flush()
    return harness
  }
  const hr = { id: 'hr-docs', name: 'HR Docs', description: null, enabled: true, allowedByEnv: true }
  const legal = { id: 'legal', name: 'Legal', description: null, enabled: true, allowedByEnv: false }

  it('shows a deployment row as provided by the deployment, with "Key set" and a Remove to choose', async () => {
    await renderDeployment()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Anthropic' }))
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Remove' })).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Open Anthropic' }))
    await flush()
    fireEvent.focus(screen.getByRole('button', { name: 'What is this for?' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Provided by your deployment. Its environment variable is no longer read.',
    )
    expect(screen.getByText('Key set')).toBeInTheDocument()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeInTheDocument()
  })

  it('names what stops in the remove confirm of a deployment row', async () => {
    await renderDeployment()
    fireEvent.click(screen.getByRole('button', { name: 'Open Anthropic' }))
    await flush()
    await chooseMenuItem('Remove')
    expect(screen.getByText('The hosted agent stops.')).toBeInTheDocument()
    expect(screen.getByText('Claude Opus 5.5 stops working.')).toBeInTheDocument()
    expect(screen.getByText('Members lose it on their next refresh, and its key is deleted.')).toBeInTheDocument()
  })

  it('adds a removed deployment connection back with a key, from the New Connection picker', async () => {
    removedRows = [{ id: 'conn-anthropic', provider: 'anthropic', name: 'Anthropic', url: anthropic.url }]
    try {
      const harness = await renderDeployment()
      fireEvent.click(screen.getByRole('button', { name: 'New Connection' }))
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Add back Anthropic' }))
      await flush()
      fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } })
      fireEvent.click(screen.getByRole('button', { name: 'Add back' }))
      await flush()
      expect(writes(harness.requests)).toEqual([
        expect.objectContaining({
          method: 'POST',
          path: 'admin/org-connections',
          body: { provider: 'anthropic', name: 'Anthropic', url: anthropic.url, apiKey: key },
        }),
      ])
    } finally {
      removedRows = []
    }
  })

  it('edits a deployment row with a read-only name, sending only the typed key', async () => {
    const harness = await renderDeployment()
    fireEvent.click(screen.getByRole('button', { name: 'Open Anthropic' }))
    await flush()
    await chooseMenuItem('Edit')
    const name = screen.getByLabelText('Name')
    expect(name).toHaveValue('Anthropic')
    expect(name).toBeDisabled()
    expect(screen.getByLabelText('Server URL')).toHaveValue('https://api.anthropic.com/')
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({ method: 'PATCH', path: 'admin/org-connections/conn-anthropic', body: { apiKey: key } }),
    ])
  })

  it("lists Haystack's pipelines with their switches and the workspace in its edit form", async () => {
    const harness = await renderDeployment()
    fireEvent.click(screen.getByRole('button', { name: 'Open Haystack' }))
    await flush()
    // The list row and the panel header name the connection; the summary under the header names its provider.
    expect(screen.getAllByText('Haystack')).toHaveLength(3)
    expect(screen.getByText('Pipelines')).toBeInTheDocument()
    expect(screen.getByText(/Hidden by the deployment's/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'HR Docs' }))
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({ method: 'PATCH', path: 'admin/deployment-agents/hr-docs', body: { enabled: false } }),
    ])
    await chooseMenuItem('Edit')
    expect(screen.getByLabelText('Workspace')).toHaveValue('docs')
  })

  describe('the pipeline price dialog', () => {
    const openPrices = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open Haystack' }))
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Edit prices for HR Docs' }))
      await flush()
    }
    afterEach(restoreViewport)

    it('keeps what is typed when the connection behind it is refreshed with a new revision', async () => {
      let haystackNow = haystack
      const harness = await renderDeployment(undefined, () => [anthropic, haystackNow])
      await openPrices()
      fireEvent.change(screen.getByLabelText('Input price'), { target: { value: '3' } })

      haystackNow = { ...haystack, updatedAt: '2026-12-01T09:00:00.000Z' }
      await act(() => harness.queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all }))
      await flush()

      expect(screen.getByLabelText('Input price')).toHaveValue('3')
    })

    it('at a phone width, keeps focus in the fields and lets Escape close only the price dialog', async () => {
      forceMobileViewport()
      await renderDeployment()
      await openPrices()
      const input = screen.getByLabelText('Input price')
      input.focus()
      fireEvent.change(input, { target: { value: '4' } })
      expect(input).toHaveFocus()
      expect(input).toHaveValue('4')

      fireEvent.keyDown(input, { key: 'Escape' })
      await flush()
      expect(screen.queryByText('Prices for HR Docs')).not.toBeInTheDocument()
      expect(screen.getByRole('dialog', { name: 'Haystack' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Edit prices for HR Docs' })).toHaveFocus()
    })
  })

  it('lets a keyless Haystack row move to a new URL, with the key marked optional and not required', async () => {
    await renderDeployment()
    fireEvent.click(screen.getByRole('button', { name: 'Open Haystack' }))
    await flush()
    await chooseMenuItem('Edit')
    const keyInput = screen.getByLabelText('API key (optional)')
    expect(keyInput).toHaveAttribute('placeholder', 'No key')
    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: 'https://haystack2.example.com' } })
    expect(keyInput).not.toHaveAttribute('required')
    expect(screen.getByRole('button', { name: 'Save Changes' })).not.toHaveAttribute('disabled')
  })

  it('says where the deployment Tinfoil key goes, and that a Haystack row without pipelines has none', async () => {
    const tinfoil: OrgProviderConnection = { ...anthropic, id: 'conn-tinfoil', provider: 'tinfoil', name: 'Tinfoil' }
    const harness = createAdminTestHarness((request) => {
      if (request.method === 'GET' && request.path === 'admin/org-connections') {
        return { body: { items: [tinfoil, haystack] } }
      }
      if (request.method === 'GET' && request.path === 'admin/deployment-agents') {
        return { body: { items: [] } }
      }
      return { body: { items: [] } }
    })
    render(<OrgConnectionsPage />, { wrapper: harness.wrapper })
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Tinfoil' }))
    await flush()
    fireEvent.focus(screen.getByRole('button', { name: 'What is this for?' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Stored on the server and sent to this URL and to the Tinfoil enclave it assigns. Members never see it.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Haystack' }))
    await flush()
    fireEvent.focus(screen.getByRole('button', { name: 'What is this for?' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Provided by your deployment. Its environment variable is no longer read.',
    )
    expect(await screen.findByText('This deployment has no pipelines.')).toBeInTheDocument()
  })

  it('renders no pipeline switch before the list arrives', async () => {
    const pending = Promise.withResolvers<FakeReply>()
    await renderDeployment(() => pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Open Haystack' }))
    await flush()
    expect(screen.queryByText('Pipelines')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'HR Docs' })).not.toBeInTheDocument()
    pending.resolve({ body: { items: [hr] } })
    await flush()
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeChecked()
  })
})
