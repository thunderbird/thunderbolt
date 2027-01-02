/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgProviderConnection } from '@shared/org-connections'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { createAdminTestHarness, type FakeReply, type FakeRequest, flush } from '../../test-utils'
import { adminQueryKeys } from '../../api/query-keys'
import { orgProviderDefinitions } from './org-provider-definitions'
import { useOrgProviderConnectionForm } from './use-org-provider-connection-form'

const custom: OrgProviderConnection = {
  id: 'conn-1',
  provider: 'custom',
  name: 'Local',
  url: 'https://models.example.com/v1',
  origin: 'admin',
  enabled: true,
  credential: { set: true, last4: 'WXYZ' },
  config: {},
  stops: { features: [], models: [], agents: [] },
  createdAt: '2026-11-30T12:00:00.000Z',
  updatedAt: '2026-11-30T12:00:00.000Z',
}

const definitionOf = (id: string) => orgProviderDefinitions.find((definition) => definition.id === id)!

const adminRequests = (requests: FakeRequest[]) => requests.filter((request) => request.path.startsWith('admin/'))

const renderForm = (
  provider: string,
  connection?: OrgProviderConnection,
  respond: (request: FakeRequest) => FakeReply = () => ({ body: custom }),
) => {
  const harness = createAdminTestHarness(respond)
  const onSaved = mock((_id: string) => {})
  const view = renderHook(
    (props: { connection?: OrgProviderConnection }) =>
      useOrgProviderConnectionForm({
        definition: definitionOf(provider),
        connection: props.connection,
        onSaved,
        onDirty: () => {},
      }),
    { wrapper: harness.wrapper, initialProps: { connection } },
  )
  return { ...view, harness, onSaved }
}

const type = (
  result: { current: ReturnType<typeof useOrgProviderConnectionForm> },
  field: 'apiKey' | 'url' | 'name',
  value: string,
) => act(() => result.current.state.dispatch({ field, value }))

describe('useOrgProviderConnectionForm', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('needs a key for a fixed provider, and creates it on that provider with no URL', async () => {
    const { result, harness, onSaved } = renderForm('anthropic')
    expect(result.current.state.authMethod).toBe('api_key')
    expect(result.current.state.valid).toBe(false)
    type(result, 'apiKey', ' sk-test-anthropic-0000 ')
    expect(result.current.state.valid).toBe(true)
    act(() => result.current.state.submit())
    await flush()
    expect(adminRequests(harness.requests)).toEqual([
      expect.objectContaining({
        method: 'POST',
        body: { provider: 'anthropic', name: 'Anthropic', apiKey: 'sk-test-anthropic-0000' },
      }),
    ])
    expect(onSaved).toHaveBeenCalledWith('conn-1')
  })

  it('creates a Haystack workspace with its URL and no key, and tests the draft URL', async () => {
    const { result, harness } = renderForm('haystack')
    expect(result.current.state.keyOptional).toBe(true)
    expect(result.current.state.valid).toBe(false)
    type(result, 'url', 'https://api.cloud.deepset.ai/api/v1/workspaces/docs')
    expect(result.current.state.valid).toBe(true)
    act(() => result.current.test.run())
    await flush()
    act(() => result.current.state.submit())
    await flush()
    expect(adminRequests(harness.requests).map((request) => request.body)).toEqual([
      { provider: 'haystack', url: 'https://api.cloud.deepset.ai/api/v1/workspaces/docs' },
      { provider: 'haystack', name: 'Haystack', url: 'https://api.cloud.deepset.ai/api/v1/workspaces/docs' },
    ])
  })

  it('edits a name without sending the key it keeps', async () => {
    const { result, harness } = renderForm('custom', custom)
    type(result, 'name', 'Local GPU')
    act(() => result.current.state.submit())
    await flush()
    expect(adminRequests(harness.requests)).toEqual([
      expect.objectContaining({ method: 'PATCH', path: 'admin/org-connections/conn-1', body: { name: 'Local GPU' } }),
    ])
  })

  it('shows the 409 for a URL change without a key inline', async () => {
    const { result } = renderForm('custom', custom, (request) =>
      request.method === 'PATCH' ? { status: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } } : { body: custom },
    )
    type(result, 'url', 'https://other.example.com/v1')
    act(() => result.current.state.submit())
    await flush()
    expect(result.current.state.error).toBe('The URL changed. Enter the key again to send it to the new URL.')
  })

  it('tests a saved connection with its stored key, and a draft with the typed one', async () => {
    const { result, harness } = renderForm('custom', custom, (request) =>
      request.path === 'admin/org-connections/test' ? { body: { ok: false, reason: 'connection' } } : { body: custom },
    )
    act(() => result.current.test.run())
    await flush()
    expect(result.current.test.result).toEqual({ ok: false, title: 'Could not reach the server' })
    type(result, 'apiKey', 'sk-test-new-key-0000')
    expect(result.current.test.result).toBeNull()
    act(() => result.current.test.run())
    await flush()
    expect(adminRequests(harness.requests).map((request) => request.body)).toEqual([
      { provider: 'custom', url: custom.url, connectionId: 'conn-1' },
      { provider: 'custom', url: custom.url, apiKey: 'sk-test-new-key-0000', connectionId: 'conn-1' },
    ])
  })

  it('drops every cached model catalog when a connection is saved, so none lists the old provider', async () => {
    const { result, harness } = renderForm('custom', custom)
    const invalidate = spyOn(harness.queryClient, 'invalidateQueries')
    type(result, 'apiKey', 'sk-test-new-key-0000')
    act(() => result.current.state.submit())
    await flush()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminQueryKeys.orgModels.catalogs })
  })

  it('says a custom pass only reached the server', async () => {
    const { result } = renderForm('custom', undefined, () => ({ body: { ok: true } }))
    type(result, 'url', 'https://models.example.com/v1')
    act(() => result.current.test.run())
    await flush()
    expect(result.current.test.result).toEqual({ ok: true, title: 'Reached the server' })
  })

  it("never sends back another admin's edit that a refetch brought in mid-edit", async () => {
    const { result, rerender, harness } = renderForm('custom', custom)
    rerender({ connection: { ...custom, name: 'Renamed elsewhere', url: 'https://moved.example.com/v1' } })
    expect(result.current.state).toMatchObject({ name: 'Local', url: custom.url, urlChanged: false, valid: false })
    type(result, 'apiKey', 'sk-test-new-key-0000')
    act(() => result.current.state.submit())
    await flush()
    expect(adminRequests(harness.requests)).toEqual([
      expect.objectContaining({ method: 'PATCH', body: { expectedUrl: custom.url, apiKey: 'sk-test-new-key-0000' } }),
    ])
  })
})
