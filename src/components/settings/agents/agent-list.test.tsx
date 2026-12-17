/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { i18n } from '@lingui/core'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { builtInAgent } from '@/defaults/agents'
import type { Agent } from '@/types/acp'
import { AgentList } from './agent-list'
import { agentProvenanceLine } from './agent-provenance'

afterEach(() => {
  cleanup()
})

const systemAgent: Agent = {
  id: 'haystack-rag',
  name: 'RAG Chat',
  type: 'managed-acp',
  transport: 'websocket',
  url: 'wss://thunderbolt.example/v1/haystack/ws',
  description: 'Retrieval-augmented chat',
  icon: null,
  isSystem: 1,
  enabled: 1,
  deletedAt: null,
  userId: null,
}

const customAgent: Agent = {
  id: 'custom-1',
  name: 'My Remote Agent',
  type: 'remote-acp',
  transport: 'websocket',
  url: 'wss://my.example.com/ws',
  description: null,
  icon: null,
  isSystem: 0,
  enabled: 1,
  deletedAt: null,
  userId: 'user-42',
}

const noop = () => {}

describe('agentProvenanceLine', () => {
  it('labels the built-in agent as built into the app', () => {
    expect(agentProvenanceLine(i18n, builtInAgent)).toBe('Your agent · built into the app')
  })

  it('labels system agents as always available', () => {
    expect(agentProvenanceLine(i18n, systemAgent)).toBe('System agent · always available')
  })

  it('labels custom agents with the endpoint host', () => {
    expect(agentProvenanceLine(i18n, customAgent)).toBe('Connected agent · my.example.com')
  })

  it('falls back to a generic label for non-URL (iroh) targets', () => {
    // iroh targets are bare base32 NodeIds / tickets, not parseable URLs.
    expect(agentProvenanceLine(i18n, { ...customAgent, transport: 'iroh', url: 'a'.repeat(52) })).toBe(
      'Connected agent · iroh peer',
    )
  })
})

describe('AgentList', () => {
  it('renders every agent as a row with its provenance line', () => {
    render(<AgentList agents={[builtInAgent, systemAgent, customAgent]} onOpenAgent={noop} />)

    expect(screen.getByTestId(`agent-row-${builtInAgent.id}`)).toBeInTheDocument()
    expect(screen.getByTestId(`agent-row-${systemAgent.id}`)).toBeInTheDocument()
    expect(screen.getByTestId(`agent-row-${customAgent.id}`)).toBeInTheDocument()

    expect(screen.getByTestId(`agent-provenance-${builtInAgent.id}`)).toHaveTextContent(
      'Your agent · built into the app',
    )
    expect(screen.getByTestId(`agent-provenance-${systemAgent.id}`)).toHaveTextContent(
      'System agent · always available',
    )
    expect(screen.getByTestId(`agent-provenance-${customAgent.id}`)).toHaveTextContent(
      'Connected agent · my.example.com',
    )
  })

  it('splits into "Your agents" and "System agents" sections when system agents exist', () => {
    render(<AgentList agents={[builtInAgent, systemAgent, customAgent]} onOpenAgent={noop} />)

    const yours = screen.getByTestId('agent-section-yours')
    const system = screen.getByTestId('agent-section-system')

    expect(yours).toHaveTextContent('Your agents')
    expect(system).toHaveTextContent('System agents')

    // Built-in + custom live under "Your agents"; the managed agent under "System agents".
    expect(yours.querySelector(`[data-testid="agent-row-${builtInAgent.id}"]`)).not.toBeNull()
    expect(yours.querySelector(`[data-testid="agent-row-${customAgent.id}"]`)).not.toBeNull()
    expect(system.querySelector(`[data-testid="agent-row-${systemAgent.id}"]`)).not.toBeNull()
  })

  it("gives an admin's org agents their own section, and leaves the deployment's under System agents", () => {
    const adminAgent: Agent = {
      ...systemAgent,
      id: 'org-coder',
      type: 'remote-acp',
      orgCategory: 'sealed',
      orgOrigin: 'admin',
    }
    const pipeline: Agent = { ...systemAgent, orgCategory: 'sealed', orgOrigin: 'deployment' }
    render(<AgentList agents={[builtInAgent, adminAgent, pipeline]} onOpenAgent={noop} />)

    const organization = screen.getByTestId('agent-section-organization')
    const system = screen.getByTestId('agent-section-system')
    expect(organization).toHaveTextContent('Organization agents')
    expect(organization.querySelector(`[data-testid="agent-row-${adminAgent.id}"]`)).not.toBeNull()
    expect(system.querySelector(`[data-testid="agent-row-${pipeline.id}"]`)).not.toBeNull()
    expect(system.querySelector(`[data-testid="agent-row-${adminAgent.id}"]`)).toBeNull()
  })

  it('shows the extra rows of your own last under Your agents', () => {
    render(
      <AgentList
        agents={[builtInAgent, systemAgent]}
        onOpenAgent={noop}
        yourAgentsExtra={<div data-testid="cli-row" />}
      />,
    )

    expect(screen.getByTestId('agent-section-yours').querySelector('[data-testid="cli-row"]')).not.toBeNull()
    expect(screen.getByTestId('agent-section-system').querySelector('[data-testid="cli-row"]')).toBeNull()
  })

  it('keeps the flat list when the extra is the only other row of your own', () => {
    render(<AgentList agents={[builtInAgent]} onOpenAgent={noop} yourAgentsExtra={<div data-testid="cli-row" />} />)

    expect(screen.getByTestId('agent-list').querySelector('[data-testid="cli-row"]')).not.toBeNull()
    expect(screen.queryByTestId('agent-section-yours')).not.toBeInTheDocument()
    expect(screen.queryByText('Your agents')).not.toBeInTheDocument()
  })

  it('shows Your agents for the extra alone, beside the organization agents', () => {
    const adminAgent: Agent = {
      ...systemAgent,
      id: 'org-coder',
      type: 'remote-acp',
      orgCategory: 'sealed',
      orgOrigin: 'admin',
    }
    render(<AgentList agents={[adminAgent]} onOpenAgent={noop} yourAgentsExtra={<div data-testid="cli-row" />} />)

    const yours = screen.getByTestId('agent-section-yours')
    expect(yours).toHaveTextContent('Your agents')
    expect(yours.querySelector('[data-testid="cli-row"]')).not.toBeNull()
    expect(screen.getByTestId('agent-section-organization')).toBeInTheDocument()
  })

  it('hides the Your agents heading when it would have no rows', () => {
    const adminAgent: Agent = {
      ...systemAgent,
      id: 'org-coder',
      type: 'remote-acp',
      orgCategory: 'sealed',
      orgOrigin: 'admin',
    }
    render(<AgentList agents={[adminAgent, systemAgent]} onOpenAgent={noop} />)

    expect(screen.queryByTestId('agent-section-yours')).not.toBeInTheDocument()
    expect(screen.queryByText('Your agents')).not.toBeInTheDocument()
    expect(screen.getByTestId('agent-section-organization')).toBeInTheDocument()
    expect(screen.getByTestId('agent-section-system')).toBeInTheDocument()
  })

  it('renders a flat list without section labels when there are no system agents', () => {
    render(<AgentList agents={[builtInAgent, customAgent]} onOpenAgent={noop} />)

    expect(screen.queryByTestId('agent-section-yours')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-section-system')).not.toBeInTheDocument()
    expect(screen.queryByText('Your agents')).not.toBeInTheDocument()
  })

  it('calls onOpenAgent with the agent when a row is clicked', () => {
    const onOpenAgent = mock<(agent: Agent) => void>(() => {})

    render(<AgentList agents={[builtInAgent, customAgent]} onOpenAgent={onOpenAgent} />)

    fireEvent.click(screen.getByRole('button', { name: `Open ${customAgent.name}` }))

    expect(onOpenAgent).toHaveBeenCalledTimes(1)
    expect(onOpenAgent.mock.calls[0][0].id).toBe(customAgent.id)
  })

  it('marks the open row as selected', () => {
    render(<AgentList agents={[builtInAgent, customAgent]} selectedId={customAgent.id} onOpenAgent={noop} />)

    expect(screen.getByRole('button', { name: `Open ${customAgent.name}` })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: `Open ${builtInAgent.name}` })).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows a Disabled suffix on disabled custom agents', () => {
    render(<AgentList agents={[{ ...customAgent, enabled: 0 }]} onOpenAgent={noop} />)

    expect(screen.getByTestId(`agent-provenance-${customAgent.id}`)).toHaveTextContent(
      'Connected agent · my.example.com · Disabled',
    )
  })
})
