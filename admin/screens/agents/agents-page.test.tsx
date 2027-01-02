/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import { orgPolicyDefaults } from '@shared/org-policies'
import { agentBackend, haystackConnection, makeHaystackAgent, makeOrgAgent } from './agent-fixtures'
import { AgentsPage } from './agents-page'

const renderPage = (backend = agentBackend()) => {
  const harness = createAdminTestHarness(backend)
  render(<AgentsPage />, { wrapper: harness.wrapper })
  return harness
}

describe('AgentsPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lists each agent with its groups and category, dimming a turned-off one', async () => {
    renderPage(
      agentBackend({
        agents: [
          makeOrgAgent(),
          makeOrgAgent({ id: 'agent-2', name: 'Writer', grants: [], enabled: false, category: 'extensible' }),
        ],
      }),
    )
    await flush()
    expect(screen.getByText('Organization agents')).toBeInTheDocument()
    expect(screen.getByText('Ops · Sealed')).toBeInTheDocument()
    expect(screen.getByText('No groups assigned · Extensible')).toBeInTheDocument()
  })

  it('keeps the policy button and one register action with nothing to list', async () => {
    renderPage(agentBackend({ agents: [], policies: { ...orgPolicyDefaults, builtin_agent_allowed: false } }))
    await flush()
    expect(screen.getByText('No agents yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Register your first agent' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Agent settings' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Register Agent' })).toBeNull()
    expect(screen.queryByPlaceholderText('Search agents')).toBeNull()
  })

  it('shows no empty state while the policies fail to load, since the built-in agent is unknown', async () => {
    renderPage((request) =>
      request.path === 'admin/policies' ? { status: 500, body: {} } : agentBackend({ agents: [] })(request),
    )
    await flush()
    expect(screen.queryByText('No agents yet')).toBeNull()
    expect(screen.getByRole('button', { name: 'Register Agent' })).toBeInTheDocument()
  })

  it('shows no empty state for an org with no agents while the built-in one is allowed', async () => {
    renderPage(agentBackend({ agents: [] }))
    await flush()
    expect(screen.queryByText('No agents yet')).toBeNull()
    expect(screen.getByRole('button', { name: 'Thunderbolt' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Register Agent' })).toBeInTheDocument()
  })

  it('keeps the search box while a search matches nothing', async () => {
    renderPage(agentBackend({ policies: { ...orgPolicyDefaults, builtin_agent_allowed: false } }))
    await flush()
    fireEvent.change(screen.getAllByPlaceholderText('Search agents')[0], { target: { value: 'zzz' } })
    await flush()
    expect(screen.getByText('No matching agents.')).toBeInTheDocument()
    expect(screen.queryByText('No agents yet')).toBeNull()
    expect(screen.getAllByPlaceholderText('Search agents').length).toBeGreaterThan(0)
  })

  it("shows only the capabilities ACP reports, and the probe's check time", async () => {
    renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: 'Capabilities' }))
    await flush()

    expect(screen.getByText('Fast model')).toBeInTheDocument()
    expect(screen.getByText('Ask')).toBeInTheDocument()
    expect(screen.getByText('Accepts images')).toBeInTheDocument()
    expect(screen.getByText('Remembers context across a session')).toBeInTheDocument()
    expect(
      screen.getByText("Runs only what it came with. Members' library skills are not shared with it."),
    ).toBeInTheDocument()
    expect(screen.getByText('Coder · version 2.0.0')).toBeInTheDocument()
    for (const dropped of ['Integrations', 'Connections', 'Tools', 'Status']) {
      expect(screen.queryByText(dropped)).toBeNull()
    }
  })

  it('shows an error state with Try again when the agents cannot load', async () => {
    renderPage(() => {
      throw new TypeError('Failed to fetch')
    })
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list")
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it("shows a refused save's reason inline and keeps the form", async () => {
    renderPage(agentBackend({ saveReply: { status: 422, body: { code: 'ORG_AGENT_TIMEOUT' } } }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Register Agent' }))
    await flush()
    fireEvent.change(screen.getByLabelText('ACP URL'), { target: { value: 'wss://slow.example.com' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Register agent' }).at(-1)!)
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("The agent didn't answer within 30 seconds.")
    expect(screen.getByLabelText('ACP URL')).toHaveValue('wss://slow.example.com')
  })

  it("explains a save conflict after reopening the form on the other admin's version", async () => {
    renderPage(agentBackend({ saveReply: { status: 409, body: { code: 'ORG_AGENT_CHANGED' } } }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: 'Details' }))
    fireEvent.change(screen.getByLabelText('ACP URL'), { target: { value: 'wss://mine.example.com/acp' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await flush()

    expect(screen.getByLabelText('ACP URL')).toHaveValue('wss://coder.example.com/acp')
    expect(screen.getByRole('alert')).toHaveTextContent("Another admin changed this agent's URL meanwhile.")
  })

  it("fills an agent's prices and saves a cache read price on its own", async () => {
    const harness = renderPage(
      agentBackend({ agents: [makeOrgAgent({ prices: { input: 2, output: 8, cacheRead: null } })] }),
    )
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    expect(screen.getByLabelText('Input price')).toHaveValue('2')
    expect(screen.getByLabelText('Output price')).toHaveValue('8')
    expect(screen.getByLabelText('Cache read price')).toHaveValue('')
    expect(screen.getByLabelText('Cache read price')).toHaveAccessibleDescription(/bill cache reads at the input price/)

    fireEvent.change(screen.getByLabelText('Cache read price'), { target: { value: '0.2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await flush()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toMatchObject([
      { body: { prices: { input: 2, output: 8, cacheRead: 0.2 } } },
    ])
  })

  it.each(['1,5', '1x5', 'abc', '1e', '-1'])('keeps %s as typed and sends nothing', async (text) => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    fireEvent.change(screen.getByLabelText('Input price'), { target: { value: text } })
    fireEvent.change(screen.getByLabelText('Output price'), { target: { value: '6' } })

    expect(screen.getByLabelText('Input price')).toHaveValue(text)
    expect(screen.getByText(/Enter input and output prices/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    fireEvent.submit(screen.getByLabelText('Input price').closest('form')!)
    await flush()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toEqual([])
  })

  it('states the largest price and ties the error to all three inputs', async () => {
    renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    fireEvent.change(screen.getByLabelText('Input price'), { target: { value: '1000000.01' } })
    fireEvent.change(screen.getByLabelText('Output price'), { target: { value: '5' } })
    const alert = screen.getByText(/Enter input and output prices/)
    expect(alert).toHaveTextContent('from 0 to 1,000,000')
    expect(alert).toHaveTextContent('Enter 0 to make a price free.')
    for (const label of ['Input price', 'Output price']) {
      expect(screen.getByLabelText(label)).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByLabelText(label)).toHaveAttribute('aria-describedby', alert.id)
    }
    const cacheRead = screen.getByLabelText('Cache read price')
    expect(cacheRead).toHaveAttribute('aria-invalid', 'true')
    expect(cacheRead).toHaveAccessibleDescription(
      `${alert.textContent} Leave this blank to bill cache reads at the input price.`,
    )
  })

  it('shows an error and blocks Save while only one price is filled', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    expect(screen.queryByText(/Enter input and output prices/)).toBeNull()

    fireEvent.change(screen.getByLabelText('Input price'), { target: { value: '1' } })
    expect(screen.getByText(/Enter input and output prices/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toEqual([])
  })

  it('asks before taking a saved group off an agent, and removes it only once saved', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Coder' }))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: 'Details' }))
    fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Ops' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Remove Ops from Coder?')).toBeInTheDocument()
    expect(within(dialog).getByText('Its members lose access to this agent when you save.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await flush()
    expect(screen.getByRole('button', { name: 'Revoke access for Ops' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Ops' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
    await flush()
    expect(screen.queryByRole('button', { name: 'Revoke access for Ops' })).toBeNull()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await flush()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toMatchObject([
      { body: { removedGroups: [{ localGroupId: 'g1' }] } },
    ])
  })

  it('lists the built-in agent only while the org allows it, and opens its panel', async () => {
    renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Thunderbolt' }))
    await flush()
    expect(screen.getByText('What it uses')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '0 MCP servers' })).toHaveAttribute(
      'href',
      '/admin/thunderbolt/connections',
    )
    cleanup()

    renderPage(agentBackend({ policies: { ...orgPolicyDefaults, builtin_agent_allowed: false } }))
    await flush()
    expect(screen.queryByRole('button', { name: 'Thunderbolt' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Coder' })).toBeInTheDocument()
  })

  it('changes one policy per switch', async () => {
    const harness = renderPage()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Agent settings' }))
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Built-in Thunderbolt agent' }))
    await flush()

    expect(harness.requests.filter((request) => request.method === 'PATCH')).toEqual([
      expect.objectContaining({ path: 'admin/policies', body: { builtin_agent_allowed: false } }),
    ])
    expect(screen.queryByRole('button', { name: 'Thunderbolt' })).toBeNull()
  })

  it('registers a Haystack pipeline on a Haystack connection, with no URL or prices', async () => {
    const harness = renderPage(agentBackend({ agents: [] }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Register Agent' }))
    await flush()
    expect(screen.getByLabelText('ACP URL')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Haystack pipeline' }))
    await flush()
    expect(screen.queryByLabelText('ACP URL')).toBeNull()
    expect(screen.queryByLabelText('Input price')).toBeNull()

    const picker = screen.getByRole('combobox', { name: 'Connection' })
    fireEvent.pointerDown(picker, { button: 0, pointerId: 1 })
    fireEvent.click(picker)
    const workspace = await screen.findByRole('option', { name: 'Docs workspace' })
    fireEvent.pointerUp(workspace, { button: 0, pointerId: 1 })
    fireEvent.click(workspace)
    await flush()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'HR Docs' } })
    fireEvent.change(screen.getByLabelText('Pipeline name'), { target: { value: 'hr-rag' } })
    fireEvent.change(screen.getByLabelText('Pipeline ID'), { target: { value: 'p-1' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Accepts files' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Register agent' }).at(-1)!)
    await flush()

    expect(harness.requests.filter((request) => request.method === 'POST')).toMatchObject([
      {
        path: 'admin/org-agents',
        body: {
          name: 'HR Docs',
          category: 'sealed',
          grants: [],
          haystack: { connectionId: 'conn-haystack', pipelineName: 'hr-rag', pipelineId: 'p-1', files: true },
        },
      },
    ])
  })

  it('opens a saved pipeline with its connection selected and no prices', async () => {
    renderPage(agentBackend({ agents: [makeHaystackAgent()] }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'HR Docs' }))
    await flush()
    expect(screen.queryByRole('radio', { name: 'Haystack pipeline' })).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Connection' })).toHaveTextContent('Docs workspace')
    expect(screen.getByLabelText('Pipeline name')).toHaveValue('hr-rag')
    expect(screen.queryByLabelText('ACP URL')).toBeNull()
    expect(screen.queryByLabelText('Input price')).toBeNull()
  })

  it('marks a saved pipeline whose connection was removed as unavailable', async () => {
    renderPage(
      agentBackend({
        agents: [makeHaystackAgent({ haystack: { ...makeHaystackAgent().haystack!, connectionId: 'conn-gone' } })],
      }),
    )
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'HR Docs' }))
    await flush()
    expect(screen.getByRole('combobox', { name: 'Connection' })).toHaveTextContent('Unavailable connection')
  })

  it('marks a saved pipeline whose connection is turned off as unavailable', async () => {
    const backend = agentBackend({ agents: [makeHaystackAgent()] })
    renderPage((request) =>
      request.method === 'GET' && request.path === 'admin/org-connections'
        ? { body: { items: [{ ...haystackConnection, enabled: false }] } }
        : backend(request),
    )
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'HR Docs' }))
    await flush()
    expect(screen.getByRole('combobox', { name: 'Connection' })).toHaveTextContent('Unavailable connection')
  })
})
