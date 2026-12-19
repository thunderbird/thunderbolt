/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { useMcpRemoteStore } from '@/stores/mcp-remote-store'
import { ThunderboltMcpRemoteDetail } from './thunderbolt-mcp-remote-detail'
import { ThunderboltMcpRemoteRow } from './thunderbolt-mcp-remote-row'

const node = 'n'.repeat(64)
const ticket = 'ticket-abc'
const secret = 'b'.repeat(64)

beforeEach(() => useMcpRemoteStore.getState().clear())
afterEach(() => {
  cleanup()
  useMcpRemoteStore.getState().clear()
})

describe('ThunderboltMcpRemoteRow', () => {
  const renderRow = (onShowPanel = () => {}) =>
    render(<ThunderboltMcpRemoteRow onOpen={() => {}} onShowPanel={onShowPanel} />)

  it('shows Off, Connecting… and On', () => {
    renderRow()
    expect(screen.getByText('Off')).toBeInTheDocument()
    act(() => useMcpRemoteStore.getState().setEnabled(true))
    expect(screen.getByText('Connecting…')).toBeInTheDocument()
    act(() => useMcpRemoteStore.getState().setTicket(ticket))
    expect(screen.getByText('On')).toBeInTheDocument()
  })

  it('turns the store on and opens the panel when the switch is flipped', () => {
    const onShowPanel = mock(() => {})
    renderRow(onShowPanel)
    fireEvent.click(screen.getByRole('switch', { name: 'Enable remote Thunderbolt MCP access' }))
    expect(useMcpRemoteStore.getState().enabled).toBe(true)
    expect(onShowPanel).toHaveBeenCalledTimes(1)
  })
})

describe('ThunderboltMcpRemoteDetail', () => {
  it('has no Connect section while off', () => {
    render(<ThunderboltMcpRemoteDetail onClose={() => {}} />)
    expect(screen.queryByText('Connect')).not.toBeInTheDocument()
    expect(screen.getByText(/No devices yet/)).toBeInTheDocument()
  })

  it('shows the relay wait text, then the ticket, command and snippet', () => {
    useMcpRemoteStore.setState({ enabled: true, secretKeyHex: secret })
    render(<ThunderboltMcpRemoteDetail onClose={() => {}} />)
    expect(screen.getByText('Connecting to the relay…')).toBeInTheDocument()

    act(() => useMcpRemoteStore.getState().setTicket(ticket))
    expect(screen.getByDisplayValue(ticket)).toBeInTheDocument()
    expect(
      screen.getByDisplayValue(`claude mcp add thunderbolt -- thunderbolt mcp connect ${ticket}`),
    ).toBeInTheDocument()
    expect(screen.getByText(/"mcpServers"/)).toHaveTextContent(`"${ticket}"`)
  })

  it('revokes an approved node', () => {
    useMcpRemoteStore.setState({ approvedNodes: [node] })
    render(<ThunderboltMcpRemoteDetail onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: `Revoke ${node}` }))
    expect(useMcpRemoteStore.getState().approvedNodes).toEqual([])
    expect(screen.getByText(/No devices yet/)).toBeInTheDocument()
  })

  it('resets the key after confirming and keeps approvals', () => {
    useMcpRemoteStore.setState({ enabled: true, secretKeyHex: secret, approvedNodes: [node], ticket })
    render(<ThunderboltMcpRemoteDetail onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset key' }))
    expect(useMcpRemoteStore.getState().secretKeyHex).toBe(secret)

    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Reset key')!)
    const state = useMcpRemoteStore.getState()
    expect(state.secretKeyHex).not.toBe(secret)
    expect(state.ticket).toBeNull()
    expect(state.approvedNodes).toEqual([node])
  })
})
