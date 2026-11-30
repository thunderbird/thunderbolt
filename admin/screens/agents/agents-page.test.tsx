/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import { agentBackend, makeOrgAgent } from './agent-fixtures'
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
    expect(screen.getByText('Custom agents')).toBeInTheDocument()
    expect(screen.getByText('Ops · Sealed')).toBeInTheDocument()
    expect(screen.getByText('No groups assigned · Extensible')).toBeInTheDocument()
  })

  it('keeps the register action with no agents', async () => {
    renderPage(agentBackend({ agents: [] }))
    await flush()
    expect(screen.getByText('No agents registered yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Register agent' })).toBeInTheDocument()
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
    expect(screen.getByText("Members' library skills are not shared with this agent.")).toBeInTheDocument()
    expect(screen.getByText('Coder · version 2.0.0')).toBeInTheDocument()
    for (const dropped of ['Integrations', 'Connections', 'Tools', 'Status']) {
      expect(screen.queryByText(dropped)).toBeNull()
    }
  })

  it("shows a refused save's reason inline and keeps the form", async () => {
    renderPage(agentBackend({ saveReply: { status: 422, body: { code: 'ORG_AGENT_TIMEOUT' } } }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Register agent' }))
    await flush()
    fireEvent.change(screen.getByLabelText('ACP URL'), { target: { value: 'wss://slow.example.com' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Register agent' }).at(-1)!)
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("The agent didn't answer within 30 seconds.")
    expect(screen.getByLabelText('ACP URL')).toHaveValue('wss://slow.example.com')
  })
})
