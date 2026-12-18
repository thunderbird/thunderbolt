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
  const onDirty = mock(() => {})
  const onAdded = mock(() => {})
  const view = renderHook(() => useOrgAddModels({ models: [teamModel], onClose, onDirty, onAdded }), {
    wrapper: harness.wrapper,
  })
  return { ...view, harness, onClose, onDirty, onAdded }
}

describe('useOrgAddModels', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('offers live, enabled connections that can hold a model, deployment ones included, each connected', async () => {
    const connections: OrgProviderConnection[] = [
      teamConnection,
      { ...teamConnection, id: 'off', name: 'Off', enabled: false },
      { ...teamConnection, id: 'exa', name: 'Exa', provider: 'exa', origin: 'deployment' },
      { ...teamConnection, id: 'anthropic', name: 'Anthropic', provider: 'anthropic', origin: 'deployment' },
      { ...teamConnection, id: 'tinfoil', name: 'Tinfoil', provider: 'tinfoil', origin: 'deployment' },
    ]
    const { result } = renderPicker(modelBackend(undefined, { connections }))
    await flush()
    expect(result.current.connections.map((connection) => connection.id)).toEqual(['conn-1', 'anthropic', 'tinfoil'])
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(result.current.connection).toEqual({ provider: 'custom', connected: true })
    expect(result.current.canLoad).toBe(true)
  })

  it('reads the catalog on the server, marks what the connection has, and adds the rest with its prices', async () => {
    const { result, harness, onClose, onDirty, onAdded } = renderPicker()
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(onDirty).not.toHaveBeenCalled()
    expect(
      harness.requests
        .find((request) => request.path === 'admin/org-models/catalog')
        ?.search.get('providerConnectionId'),
    ).toBe('conn-1')
    expect(result.current.visibleModels.map((model) => model.id)).toEqual(['llama-3.3', 'qwen-3'])
    expect([...result.current.existingIds]).toEqual(['llama-3.3'])
    act(() => result.current.toggleModel('llama-3.3'))
    act(() => result.current.toggleModel('qwen-3'))
    // A pick is work a close would lose, so the page asks before dropping it.
    expect(onDirty).toHaveBeenCalled()
    // Nothing priced for qwen-3 yet: Add stays off until input and output are typed.
    expect(result.current.canSubmit).toBe(false)
    act(() => result.current.setPrice('qwen-3', 'input', '1.5'))
    act(() => result.current.setPrice('qwen-3', 'output', '6'))
    expect(result.current.canSubmit).toBe(true)
    act(() => result.current.submit())
    await flush()
    expect(harness.requests.filter((request) => request.method === 'POST')).toEqual([
      expect.objectContaining({
        path: 'admin/org-models',
        body: {
          providerConnectionId: 'conn-1',
          models: [
            {
              model: 'qwen-3',
              name: 'Qwen 3',
              imageSupport: 'supported',
              prices: { input: 1.5, output: 6, cacheRead: null },
            },
          ],
        },
      }),
    ])
    expect(onAdded).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('prefills a model’s prices and sends them only when a field changed', async () => {
    const prices = [{ model: 'qwen-3', input: 2, output: 8, cacheRead: 0.5 }]
    const { result, harness } = renderPicker(modelBackend(undefined, { prices }))
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    expect(
      harness.requests
        .find((request) => request.path === 'admin/org-models/prices')
        ?.search.get('providerConnectionId'),
    ).toBe('conn-1')
    act(() => result.current.toggleModel('qwen-3'))
    expect(result.current.priceFields).toEqual([
      { id: 'qwen-3', name: 'Qwen 3', fields: { input: '2', output: '8', cacheRead: '0.5' }, isInvalid: false },
    ])
    expect(result.current.canSubmit).toBe(true)
    act(() => result.current.submit())
    await flush()
    const [unchanged] = harness.requests.filter((request) => request.method === 'POST')
    expect(unchanged.body).toEqual({
      providerConnectionId: 'conn-1',
      models: [{ model: 'qwen-3', name: 'Qwen 3', imageSupport: 'supported' }],
    })
  })

  it('prefills from the prices the catalog lists when no price row exists, and sends them with its context window', async () => {
    const catalog = {
      body: {
        ok: true,
        items: [
          {
            id: 'qwen-3',
            name: 'Qwen 3',
            contextWindow: 128_000,
            prices: { input: 1.5, output: 4, cacheRead: 0.2 },
          },
          { id: 'kimi', name: 'Kimi', prices: { input: 3, output: 9, cacheRead: null } },
        ],
      },
    }
    const prices = [{ model: 'kimi', input: 2, output: 8, cacheRead: null }]
    const { result, harness } = renderPicker(
      modelBackend((request) => (request.path === 'admin/org-models/catalog' ? catalog : undefined), { prices }),
    )
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.toggleModel('qwen-3'))
    act(() => result.current.toggleModel('kimi'))
    // A stored price row wins over the catalog's list price.
    expect(result.current.priceFields).toEqual([
      { id: 'qwen-3', name: 'Qwen 3', fields: { input: '1.5', output: '4', cacheRead: '0.2' }, isInvalid: false },
      { id: 'kimi', name: 'Kimi', fields: { input: '2', output: '8', cacheRead: '' }, isInvalid: false },
    ])
    act(() => result.current.submit())
    await flush()
    const [post] = harness.requests.filter((request) => request.method === 'POST')
    expect((post.body as { models: unknown[] }).models).toEqual([
      {
        model: 'qwen-3',
        name: 'Qwen 3',
        imageSupport: null,
        contextWindow: 128_000,
        prices: { input: 1.5, output: 4, cacheRead: 0.2 },
      },
      { model: 'kimi', name: 'Kimi', imageSupport: null },
    ])
  })

  it('sends a changed price whole, and blocks Add on an invalid one', async () => {
    const prices = [{ model: 'qwen-3', input: 2, output: 8, cacheRead: 0.5 }]
    const { result, harness } = renderPicker(modelBackend(undefined, { prices }))
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.toggleModel('qwen-3'))
    act(() => result.current.setPrice('qwen-3', 'output', '-1'))
    expect(result.current.canSubmit).toBe(false)
    act(() => result.current.setPrice('qwen-3', 'output', '9'))
    act(() => result.current.submit())
    await flush()
    const [post] = harness.requests.filter((request) => request.method === 'POST')
    expect((post.body as { models: unknown[] }).models).toEqual([
      expect.objectContaining({ model: 'qwen-3', prices: { input: 2, output: 9, cacheRead: 0.5 } }),
    ])
  })

  it('accepts a cache read price written with an exponent, and blocks a half-typed one', async () => {
    const { result } = renderPicker(modelBackend(undefined, { prices: [] }))
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.toggleModel('qwen-3'))
    act(() => result.current.setPrice('qwen-3', 'input', '1'))
    act(() => result.current.setPrice('qwen-3', 'output', '2'))
    act(() => result.current.setPrice('qwen-3', 'cacheRead', '1e-3'))
    expect(result.current.canSubmit).toBe(true)
    act(() => result.current.setPrice('qwen-3', 'cacheRead', '1e'))
    expect(result.current.canSubmit).toBe(false)
  })

  it('clears a stored cache read price when its field is emptied', async () => {
    const prices = [{ model: 'qwen-3', input: 2, output: 8, cacheRead: 0.5 }]
    const { result, harness } = renderPicker(modelBackend(undefined, { prices }))
    await flush()
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.toggleModel('qwen-3'))
    act(() => result.current.setPrice('qwen-3', 'cacheRead', ''))
    expect(result.current.canSubmit).toBe(true)
    act(() => result.current.submit())
    await flush()
    const [post] = harness.requests.filter((request) => request.method === 'POST')
    expect((post.body as { models: unknown[] }).models).toEqual([
      expect.objectContaining({ model: 'qwen-3', prices: { input: 2, output: 8, cacheRead: null } }),
    ])
  })

  it('sends the visibility only when it is not the default', async () => {
    const prices = [{ model: 'qwen-3', input: 2, output: 8, cacheRead: null }]
    const { result, harness } = renderPicker(modelBackend(undefined, { prices }))
    await flush()
    expect(result.current.visibility).toBe('members')
    act(() => result.current.changeConnection('conn-1'))
    await flush()
    act(() => result.current.toggleModel('qwen-3'))
    act(() => result.current.setVisibility('everyone'))
    act(() => result.current.submit())
    await flush()
    const [post] = harness.requests.filter((request) => request.method === 'POST')
    expect((post.body as { models: unknown[] }).models).toEqual([expect.objectContaining({ visibility: 'everyone' })])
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
    act(() => result.current.setPrice('qwen-3', 'input', '1'))
    act(() => result.current.setPrice('qwen-3', 'output', '2'))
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
