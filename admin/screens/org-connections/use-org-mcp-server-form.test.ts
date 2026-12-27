/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgMcpServer } from '@shared/org-connections'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, type FakeRequest, flush } from '../../test-utils'
import { useOrgMcpServerForm } from './use-org-mcp-server-form'

const keyed: OrgMcpServer = {
  id: 'mcp-1',
  name: 'Docs',
  type: 'http',
  url: 'https://docs.example.com/mcp',
  enabled: true,
  credential: { set: true, last4: 'WXYZ' },
  createdAt: '2026-11-30T12:00:00.000Z',
  updatedAt: '2026-11-30T12:00:00.000Z',
}

/** The admin API requests, past the session read the harness makes. */
const adminRequests = (requests: FakeRequest[]) => requests.filter((request) => request.path.startsWith('admin/'))

const renderForm = (
  server?: OrgMcpServer,
  respond: (request: FakeRequest) => { status?: number; body?: unknown } = () => ({ body: { ...keyed } }),
) => {
  const harness = createAdminTestHarness(respond)
  const onSaved = mock((_id: string) => {})
  const view = renderHook(
    (props: { server?: OrgMcpServer }) => useOrgMcpServerForm({ server: props.server, onSaved, onDirty: () => {} }),
    { wrapper: harness.wrapper, initialProps: { server } },
  )
  return { ...view, harness, onSaved }
}

describe('useOrgMcpServerForm', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('opens an edit with the stored key held by the server, and tests through the server with it', async () => {
    const { result, harness } = renderForm(keyed, () => ({ body: { ok: true, tools: ['echo'] } }))
    expect(result.current.form).toMatchObject({ editingServerId: 'mcp-1', name: 'Docs', hasStoredBearerToken: true })
    await act(async () => {
      await result.current.form.testConnection()
    })
    expect(adminRequests(harness.requests)).toEqual([
      expect.objectContaining({
        path: 'admin/org-mcp-servers/test',
        body: { type: 'http', url: keyed.url, serverId: 'mcp-1' },
      }),
    ])
    expect(result.current.form.testResult).toEqual({ kind: 'success', tools: ['echo'] })
  })

  it('reads an unauthorized test as a rejected key', async () => {
    const { result } = renderForm(keyed, () => ({ body: { ok: false, reason: 'unauthorized' } }))
    await act(async () => {
      await result.current.form.testConnection()
    })
    expect(result.current.form.testResult).toEqual({ kind: 'token-rejected' })
  })

  it('hides the key for SSE, says the stored key goes, and clears it on save', async () => {
    const { result, harness, onSaved } = renderForm(keyed)
    expect(result.current.hideTokenField).toBe(false)
    act(() => result.current.form.changeTransport('sse'))
    expect(result.current.hideTokenField).toBe(true)
    expect(result.current.transportHint).toBe("SSE servers can't use a key. Saving removes the stored key.")
    expect(result.current.form.isClearingStoredToken).toBe(true)

    act(() => result.current.submit())
    await flush()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toEqual([
      expect.objectContaining({ path: 'admin/org-mcp-servers/mcp-1', body: { type: 'sse', token: null } }),
    ])
    expect(onSaved).toHaveBeenCalledWith('mcp-1')
  })

  it('never sends a typed key for an SSE server it adds', async () => {
    const { result, harness } = renderForm(undefined)
    act(() => result.current.form.changeUrl('https://docs.example.com/sse'))
    act(() => result.current.form.changeToken('sk-test-typed-0000'))
    act(() => result.current.form.changeTransport('sse'))
    expect(result.current.transportHint).toBe("SSE servers can't use a key.")
    expect(result.current.form.token).toBe('')
    act(() => result.current.submit())
    await flush()
    expect(
      harness.requests.find((request) => request.method === 'POST' && request.path === 'admin/org-mcp-servers'),
    ).toMatchObject({ body: { name: 'example', type: 'sse', url: 'https://docs.example.com/sse' } })
  })

  it('sends a typed key, and saves an edit that changes nothing without a request', async () => {
    const created = renderForm(undefined)
    act(() => created.result.current.form.changeUrl('https://docs.example.com/mcp'))
    act(() => created.result.current.form.changeToken('sk-test-typed-0000'))
    act(() => created.result.current.submit())
    await flush()
    expect(
      created.harness.requests.find((request) => request.method === 'POST' && request.path === 'admin/org-mcp-servers')
        ?.body,
    ).toEqual({
      name: 'example',
      type: 'http',
      url: 'https://docs.example.com/mcp',
      token: 'sk-test-typed-0000',
    })
    cleanup()

    const unchanged = renderForm(keyed)
    act(() => unchanged.result.current.submit())
    await flush()
    expect(
      adminRequests(unchanged.harness.requests).filter((request) => request.path !== 'admin/org-mcp-servers/test'),
    ).toEqual([])
    expect(unchanged.onSaved).toHaveBeenCalledWith('mcp-1')
  })

  it("never sends back another admin's edit that a refetch brought in mid-edit", async () => {
    const { result, rerender, harness } = renderForm(keyed)
    // Another admin renames the server and moves it; the list refetches and hands the panel the new row.
    rerender({ server: { ...keyed, name: 'Renamed elsewhere', url: 'https://moved.example.com/mcp' } })
    act(() => result.current.form.changeToken('sk-test-new-token-0000'))
    act(() => result.current.submit())
    await flush()
    expect(adminRequests(harness.requests).filter((request) => request.method === 'PATCH')).toEqual([
      expect.objectContaining({
        path: 'admin/org-mcp-servers/mcp-1',
        body: { expectedUrl: expect.any(String), token: 'sk-test-new-token-0000' },
      }),
    ])
  })

  it('keeps the stored key after a round trip to SSE and back', async () => {
    const { result, harness } = renderForm(keyed)
    act(() => result.current.form.changeTransport('sse'))
    expect(result.current.form.isClearingStoredToken).toBe(true)
    act(() => result.current.form.changeTransport('http'))
    expect(result.current.form.isClearingStoredToken).toBe(false)
    expect(result.current.transportHint).toBeUndefined()
    act(() => result.current.form.changeName('Docs 2'))
    act(() => result.current.submit())
    await flush()
    expect(adminRequests(harness.requests).filter((request) => request.method === 'PATCH')).toEqual([
      expect.objectContaining({ body: { name: 'Docs 2' } }),
    ])
  })

  it('clears a key left behind at the old URL when the URL changes with no new key', async () => {
    const { result, harness } = renderForm(keyed)
    act(() => result.current.form.changeUrl('https://moved.example.com/mcp'))
    expect(result.current.form.isStoredCredentialLeftBehind).toBe(true)
    act(() => result.current.submit())
    await flush()
    expect(adminRequests(harness.requests).filter((request) => request.method === 'PATCH')).toEqual([
      expect.objectContaining({ body: { url: 'https://moved.example.com/mcp', token: null } }),
    ])
  })

  it('keeps the key when only a trailing slash changes, as the server sees no URL change', async () => {
    const { result, harness } = renderForm(keyed)
    act(() => result.current.form.changeUrl(`${keyed.url}/`))
    act(() => result.current.submit())
    await flush()
    expect(adminRequests(harness.requests).filter((request) => request.method === 'PATCH')).toEqual([
      expect.objectContaining({ body: { url: `${keyed.url}/` } }),
    ])
  })
})
