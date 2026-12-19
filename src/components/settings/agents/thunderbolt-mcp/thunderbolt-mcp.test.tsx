/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { type ReactNode, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { getClock } from '@/testing-library'
import { ThunderboltMcpDetail } from './thunderbolt-mcp-detail'
import { ThunderboltMcpRow } from './thunderbolt-mcp-row'
import { type McpServerApi, type McpStatus, useThunderboltMcpState } from './use-thunderbolt-mcp-state'

afterEach(cleanup)

const settle = () =>
  act(async () => {
    await getClock().runAllAsync()
  })

const off: McpStatus = { enabled: false, running: false, port: 17430, error: null, token: null }
const running: McpStatus = { enabled: true, running: true, port: 17430, error: null, token: 'tok-1' }

const makeApi = (initial: McpStatus, overrides: Partial<McpServerApi> = {}): McpServerApi => ({
  getStatus: mock(async () => initial),
  setEnabled: mock(async () => running),
  regenerateToken: mock(async () => ({ ...running, token: 'tok-2' })),
  ...overrides,
})

const wrapper = ({ children }: { children: ReactNode }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('useThunderboltMcpState', () => {
  it('reads the initial status', async () => {
    const { result } = renderHook(() => useThunderboltMcpState(makeApi(off)), { wrapper })
    await settle()
    expect(result.current.statusText).toBe('Off')
    expect(result.current.status?.enabled).toBe(false)
  })

  it('stores the status returned by a toggle', async () => {
    const api = makeApi(off)
    const { result } = renderHook(() => useThunderboltMcpState(api), { wrapper })
    await settle()
    expect(result.current.statusText).toBe('Off')

    await act(async () => {
      result.current.setEnabled(true)
      await getClock().runAllAsync()
    })

    expect((api.setEnabled as ReturnType<typeof mock>).mock.calls[0][0]).toBe(true)
    await settle()
    expect(result.current.statusText).toBe('Running')
    expect(result.current.status?.token).toBe('tok-1')
  })

  it('shows the port-in-use text', async () => {
    const api = makeApi({ ...off, enabled: true, error: 'port_in_use' })
    const { result } = renderHook(() => useThunderboltMcpState(api), { wrapper })
    await settle()
    expect(result.current.hasError).toBe(true)
    expect(result.current.statusText).toBe('Port 17430 is already in use by another app.')
  })

  it('shows the generic bind failure text', async () => {
    const api = makeApi({ ...off, enabled: true, error: 'bind_failed' })
    const { result } = renderHook(() => useThunderboltMcpState(api), { wrapper })
    await settle()
    expect(result.current.statusText).toBe("Couldn't start the server.")
  })

  it('replaces the token on regenerate', async () => {
    const api = makeApi(running)
    const { result } = renderHook(() => useThunderboltMcpState(api), { wrapper })
    await settle()
    expect(result.current.status?.token).toBe('tok-1')

    await act(async () => {
      await result.current.regenerateToken()
    })

    await settle()
    expect(result.current.status?.token).toBe('tok-2')
  })
})

describe('ThunderboltMcpDetail', () => {
  it('shows the server URL as a disabled field and copies it', async () => {
    const writeText = mock(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<ThunderboltMcpDetail onClose={() => {}} api={makeApi(running)} />, { wrapper })
    await settle()

    const urlInput = screen.getByLabelText('Server URL')
    expect(urlInput).toBeDisabled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy server URL' }))
      await getClock().runAllAsync()
    })
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toBe((urlInput as HTMLInputElement).value)
  })

  it('copies the real token while the field stays masked', async () => {
    const writeText = mock(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<ThunderboltMcpDetail onClose={() => {}} api={makeApi(running)} />, { wrapper })
    await settle()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy token' }))
      await getClock().runAllAsync()
    })
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toBe('tok-1')
    expect(screen.getByLabelText('Token')).toHaveValue('•'.repeat(24))
  })

  it('re-masks the token after regenerate', async () => {
    render(<ThunderboltMcpDetail onClose={() => {}} api={makeApi(running)} />, { wrapper })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Show token' }))
    expect(screen.getByLabelText('Token')).toHaveValue('tok-1')

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate token' }))
    await settle()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
      await getClock().runAllAsync()
    })
    await settle()
    expect(screen.getByLabelText('Token')).toHaveValue('•'.repeat(24))
  })

  it('hides the connection details until a token exists', async () => {
    render(<ThunderboltMcpDetail onClose={() => {}} api={makeApi(off)} />, { wrapper })
    await settle()
    expect(screen.getByRole('switch', { name: 'Enable Thunderbolt MCP server' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy command' })).toBeNull()
  })

  it('masks the token until Show is pressed and asks before regenerating', async () => {
    const api = makeApi(running)
    render(<ThunderboltMcpDetail onClose={() => {}} api={api} />, { wrapper })

    await settle()
    const tokenInput = screen.getByLabelText('Token')
    expect(tokenInput).toBeDisabled()
    expect(tokenInput).toHaveValue('•'.repeat(24))
    fireEvent.click(screen.getByRole('button', { name: 'Show token' }))
    expect(tokenInput).toHaveValue('tok-1')

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate token' }))
    expect(api.regenerateToken).not.toHaveBeenCalled()
    await settle()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
      await getClock().runAllAsync()
    })
    expect(api.regenerateToken).toHaveBeenCalledTimes(1)
  })

  it('keeps the token out of the claude command until it is copied', async () => {
    const writeText = mock(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<ThunderboltMcpDetail onClose={() => {}} api={makeApi(running)} />, { wrapper })
    await settle()

    const commandInput = screen.getByLabelText('Add it to Claude Code')
    expect(commandInput).toBeDisabled()
    const shown = (commandInput as HTMLInputElement).value
    expect(shown).toContain('claude mcp add --transport http thunderbolt')
    expect(shown).toContain('Bearer ' + '•'.repeat(24))
    expect(shown).not.toContain('tok-1')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
      await getClock().runAllAsync()
    })
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain('Bearer tok-1')
  })

  it('closes the confirm dialog and shows an error when regenerating fails', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const api = makeApi(running, {
      regenerateToken: mock(async () => {
        throw new Error('save failed')
      }),
    })
    render(<ThunderboltMcpDetail onClose={() => {}} api={api} />, { wrapper })
    await settle()

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate token' }))
    await settle()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
      await getClock().runAllAsync()
    })

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't update the Thunderbolt MCP server. Try again.")
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
    error.mockRestore()
  })

  it('shows an error when the toggle fails', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const api = makeApi(off, {
      setEnabled: mock(async () => {
        throw new Error('save failed')
      }),
    })
    render(<ThunderboltMcpDetail onClose={() => {}} api={api} />, { wrapper })
    await settle()

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Enable Thunderbolt MCP server' }))
      await getClock().runAllAsync()
    })

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't update the Thunderbolt MCP server. Try again.")
    error.mockRestore()
  })

  it('drops the alert once the other action succeeds', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const api = makeApi(off, {
      regenerateToken: mock(async () => {
        throw new Error('save failed')
      }),
    })
    const { result } = renderHook(() => useThunderboltMcpState(api), { wrapper })
    await settle()

    await act(async () => {
      result.current.regenerateToken()
      await getClock().runAllAsync()
    })
    expect(result.current.actionFailed).toBe(true)
    expect(error).toHaveBeenCalled()

    await act(async () => {
      result.current.setEnabled(true)
      await getClock().runAllAsync()
    })
    expect(result.current.actionFailed).toBe(false)
    error.mockRestore()
  })
})

describe('ThunderboltMcpRow', () => {
  const renderRow = async (api: McpServerApi) => {
    const onOpen = mock(() => {})
    const onShowPanel = mock(() => {})
    render(<ThunderboltMcpRow onOpen={onOpen} onShowPanel={onShowPanel} api={api} />, { wrapper })
    await settle()
    return { onOpen, onShowPanel }
  }
  const rowSwitch = () => screen.getByRole('switch', { name: 'Enable Thunderbolt MCP server' })

  it('enables the server and shows the panel when switched on', async () => {
    const api = makeApi(off)
    const { onOpen, onShowPanel } = await renderRow(api)
    expect(rowSwitch()).not.toBeChecked()

    await act(async () => {
      fireEvent.click(rowSwitch())
      await getClock().runAllAsync()
    })

    expect((api.setEnabled as ReturnType<typeof mock>).mock.calls[0][0]).toBe(true)
    expect(onShowPanel).toHaveBeenCalledTimes(1)
    expect(onOpen).not.toHaveBeenCalled()
    expect(rowSwitch()).toBeChecked()
  })

  it('shows the panel even when enabling ends in an error status', async () => {
    const api = makeApi(off, {
      setEnabled: mock(async () => ({ ...off, enabled: true, error: 'port_in_use' as const })),
    })
    const { onShowPanel } = await renderRow(api)

    await act(async () => {
      fireEvent.click(rowSwitch())
      await getClock().runAllAsync()
    })

    expect(onShowPanel).toHaveBeenCalledTimes(1)
  })

  it('shows the panel with the error alert when the enable is rejected', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const api = makeApi(off, {
      setEnabled: mock(async () => {
        throw new Error('save failed')
      }),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const Harness = () => {
      const [open, setOpen] = useState(false)
      return (
        <>
          <ThunderboltMcpRow onOpen={() => {}} onShowPanel={() => setOpen(true)} api={api} />
          {open && <ThunderboltMcpDetail onClose={() => {}} api={api} />}
        </>
      )
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    )
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Enable Thunderbolt MCP server' }))
      await getClock().runAllAsync()
    })

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't update the Thunderbolt MCP server. Try again.")
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('disables the server without opening anything when switched off', async () => {
    const api = makeApi(running, { setEnabled: mock(async () => off) })
    const { onOpen, onShowPanel } = await renderRow(api)
    expect(rowSwitch()).toBeChecked()

    await act(async () => {
      fireEvent.click(rowSwitch())
      await getClock().runAllAsync()
    })

    expect((api.setEnabled as ReturnType<typeof mock>).mock.calls[0][0]).toBe(false)
    expect(onShowPanel).not.toHaveBeenCalled()
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('opens the panel when the row is clicked, without touching the server', async () => {
    const api = makeApi(off)
    const { onOpen, onShowPanel } = await renderRow(api)

    fireEvent.click(screen.getByRole('button', { name: 'Open Thunderbolt MCP' }))

    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onShowPanel).not.toHaveBeenCalled()
    expect(api.setEnabled).not.toHaveBeenCalled()
  })

  it('does not trigger the row open from the switch click or keyboard', async () => {
    const { onOpen } = await renderRow(makeApi(off))

    await act(async () => {
      fireEvent.click(rowSwitch())
      fireEvent.keyDown(rowSwitch(), { key: ' ' })
      fireEvent.keyDown(rowSwitch(), { key: 'Enter' })
      await getClock().runAllAsync()
    })

    expect(onOpen).not.toHaveBeenCalled()
  })
})
