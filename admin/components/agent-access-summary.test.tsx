/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { AdminApiError } from '../api/client'
import { AgentAccessSummary, type AgentAccessItem } from './agent-access-summary'

const LocationState = () => <p data-testid="state">{JSON.stringify(useLocation().state)}</p>

const renderSummary = (items: AgentAccessItem[] | undefined, error: Error | null = null) =>
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<AgentAccessSummary items={items} error={error} empty="No agents." />} />
        <Route path="/admin/agents" element={<LocationState />} />
      </Routes>
    </MemoryRouter>,
  )

const adminAgent = (sources?: AgentAccessItem['sources']): AgentAccessItem => ({
  agent: { id: 'a1', name: 'Reviewer', origin: 'admin' },
  sources,
})

describe('AgentAccessSummary', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows a skeleton, not the empty text, until the read answers', () => {
    renderSummary(undefined)
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()
    expect(screen.queryByText('No agents.')).not.toBeInTheDocument()
  })

  it('shows the empty text once the read answers with no agents', () => {
    renderSummary([])
    expect(screen.getByText('No agents.')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading' })).not.toBeInTheDocument()
  })

  it('shows only the error when the read fails before answering', () => {
    renderSummary(undefined, new AdminApiError(500, 'INTERNAL', {}))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading' })).not.toBeInTheDocument()
    expect(screen.queryByText('No agents.')).not.toBeInTheDocument()
  })

  it('keeps the agents beside the error of a failed refetch', () => {
    renderSummary([adminAgent()], new AdminApiError(500, 'INTERNAL', {}))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Reviewer' })).toBeInTheDocument()
  })

  it('links an admin agent to its panel on Agents', () => {
    renderSummary([adminAgent()])
    fireEvent.click(screen.getByRole('link', { name: 'Reviewer' }))
    expect(screen.getByTestId('state')).toHaveTextContent(JSON.stringify({ adminOpenItem: 'a1' }))
  })

  it('names a deployment agent without a link, available to everyone', () => {
    renderSummary([{ agent: { id: 'd1', name: 'Helper', origin: 'deployment' }, sources: [{ kind: 'everyone' }] }])
    expect(screen.getByText('Helper')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText('Everyone')).toBeInTheDocument()
  })

  it('says which group each grant reaches the member through', () => {
    renderSummary([
      adminAgent([
        { kind: 'local_group', groupId: 'g1', name: 'Ops' },
        { kind: 'scim_group', connectionId: 'c1', scimGroupId: 's1', displayName: 'Engineers' },
        { kind: 'scim_group', connectionId: 'c1', scimGroupId: 's2', displayName: null },
      ]),
    ])
    expect(screen.getByText('From Ops')).toBeInTheDocument()
    expect(screen.getByText('From Engineers')).toBeInTheDocument()
    expect(screen.getByText('From Unknown group')).toBeInTheDocument()
  })
})
