/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { answerApproval, requestApproval, resetDenyCooldown } from '@/mcp-server/remote-approvals'
import { McpRemoteApprovalDialog } from './mcp-remote-approval-dialog'

const nodeId = 'a'.repeat(64)

describe('McpRemoteApprovalDialog', () => {
  let controller: AbortController

  beforeEach(() => {
    controller = new AbortController()
  })

  afterEach(() => {
    controller.abort()
    resetDenyCooldown()
    cleanup()
  })

  const ask = () => {
    let result: ReturnType<typeof requestApproval> | undefined
    act(() => {
      result = requestApproval(nodeId, controller.signal)
    })
    return result as ReturnType<typeof requestApproval>
  }

  it('renders nothing while no prompt is pending', () => {
    render(<McpRemoteApprovalDialog />)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('shows the NodeId and resolves allowed on Allow', async () => {
    render(<McpRemoteApprovalDialog />)
    const result = ask()
    expect(screen.getByText(nodeId)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(await result).toBe('allowed')
  })

  it('resolves denied on Deny', async () => {
    render(<McpRemoteApprovalDialog />)
    const result = ask()
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(await result).toBe('denied')
  })

  it('resolves denied on Escape', async () => {
    render(<McpRemoteApprovalDialog />)
    const result = ask()
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(await result).toBe('denied')
  })

  it('keeps answerApproval a no-op when nothing is pending', () => {
    expect(() => answerApproval(nodeId, true)).not.toThrow()
  })
})
