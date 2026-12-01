/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgProviderConnection } from '@shared/org-connections'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, type FakeReply, type FakeRequest, flush } from '../../test-utils'
import { modelBackend, teamConnection, teamModel } from './org-model-fixtures'
import { useOrgAddModels } from './use-org-add-models'
import { adminQueryKeys } from '../../api/query-keys'

const renderPicker = (respond: (request: FakeRequest) => FakeReply | Promise<FakeReply> = modelBackend()) => {
  const harness = createAdminTestHarness(respond)
  const onClose = mock(() => {})
  const view = renderHook(() => useOrgAddModels({ models: [teamModel], onClose }), { wrapper: harness.wrapper })
  return { ...view, harness, onClose }
}

describe('useOrgAddModels', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('offers only live, enabled admin connections that can hold a model, each connected', async () => {
    const connections: OrgProviderConnection[] = [
      teamConnection,
      { ...teamConnection, id: 'off', name: 'Off', enabled: false },
      { ...teamConnection, id: 'exa', name: 'Exa', provider: 'exa', origin: 'deployment' },
      // The deployment's Anthropic has a wire, but runs only the built-in models.
      { ...teamConnection, id: 'anthropic', name: 'Anthropic', provider: 'anthropic', origin: 'deployment' },
    ]
    const { result } = renderPicker(modelBackend(undefined, { connections }))
    await flush()
    expect(result.current.connections.map((connection) => connection.id)).toEqual(['conn-1'])
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(result.current.connection).toEqual({ provider: 'custom', connected: true })
    expect(result.current.canLoad).toBe(true)
  })

  it('reads the catalog on the server, marks what the connection has, and adds the rest', async () => {
    const { result, harness, onClose } = renderPicker()
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(
      harness.requests
        .find((request) => request.path === 'admin/org-models/catalog')
        ?.search.get('providerConnectionId'),
    ).toBe('conn-1')
    expect(result.current.visibleModels.map((model) => model.id)).toEqual(['llama-3.3', 'qwen-3'])
    expect([...result.current.existingIds]).toEqual(['llama-3.3'])
    act(() => result.current.toggleModel('llama-3.3'))
    act(() => result.current.toggleModel('qwen-3'))
    act(() => result.current.submit())
    await flush()
    expect(harness.requests.filter((request) => request.method === 'POST')).toEqual([
      expect.objectContaining({
        path: 'admin/org-models',
        body: {
          providerConnectionId: 'conn-1',
          models: [{ model: 'qwen-3', name: 'Qwen 3', imageSupport: 'supported' }],
        },
      }),
    ])
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows a catalog failure by its reason', async () => {
    const backend = modelBackend((request) =>
      request.path === 'admin/org-models/catalog' ? { body: { ok: false, reason: 'auth' } } : undefined,
    )
    const { result } = renderPicker(backend)
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(result.current.catalogError).toBe('The key was refused')
    expect(result.current.canSubmit).toBe(false)
  })

  it('says so when the connections fail to load', async () => {
    const backend = modelBackend((request) =>
      request.path === 'admin/org-connections' ? { status: 500, body: {} } : undefined,
    )
    const { result } = renderPicker(backend)
    await flush()
    expect(result.current.connections).toEqual([])
    expect(result.current.submitError).toBe('Something went wrong. Try again.')
  })

  it('keeps Add off after a catalog re-read fails, and reads the catalog once across list changes', async () => {
    const state = { fail: false }
    const backend = modelBackend((request) =>
      request.path === 'admin/org-models/catalog' && state.fail ? { status: 500, body: {} } : undefined,
    )
    const { result, harness } = renderPicker(backend)
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.toggleModel('qwen-3'))
    expect(result.current.canSubmit).toBe(true)
    const catalogReads = () => harness.requests.filter((request) => request.path === 'admin/org-models/catalog')
    await act(async () => {
      await harness.queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.all })
    })
    await flush()
    expect(catalogReads()).toHaveLength(1)
    state.fail = true
    act(() => result.current.refresh())
    await flush()
    expect(catalogReads()).toHaveLength(2)
    expect(result.current.catalogError).not.toBeNull()
    expect(result.current.canSubmit).toBe(false)
  })

  it('reads a refused catalog again on the next opening of the connection', async () => {
    const backend = modelBackend((request) =>
      request.path === 'admin/org-models/catalog' ? { body: { ok: false, reason: 'auth' } } : undefined,
    )
    const { result, harness } = renderPicker(backend)
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.changeConnection(''))
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(harness.requests.filter((request) => request.path === 'admin/org-models/catalog')).toHaveLength(2)
  })
})
