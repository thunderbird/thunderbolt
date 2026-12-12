/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgModel } from '@shared/org-models'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, type FakeReply, type FakeRequest, flush } from '../../test-utils'
import { modelBackend, teamModel } from './org-model-fixtures'
import { changedOrgModelFields, useOrgModelEditState } from './use-org-model-edit-state'

const writes = (requests: FakeRequest[]) =>
  requests.filter((request) => request.method !== 'GET' && request.path !== 'admin/org-models/test')

const pricedModel: OrgModel = { ...teamModel, prices: { input: 2, output: 8, cacheRead: 0.5 } }

const renderEditor = (
  respond: (request: FakeRequest) => FakeReply | Promise<FakeReply> = modelBackend(),
  opened: OrgModel = teamModel,
) => {
  const harness = createAdminTestHarness(respond)
  const onSaved = mock(() => {})
  const onDirtyChange = mock((_dirty: boolean) => {})
  const view = renderHook(
    (props: { model: OrgModel }) => useOrgModelEditState({ model: props.model, onSaved, onDirtyChange }),
    { wrapper: harness.wrapper, initialProps: { model: opened } },
  )
  return { ...view, harness, onSaved, onDirtyChange }
}

describe('useOrgModelEditState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('sends only the fields that changed, trimmed', () => {
    const values = { name: 'Team Llama', model: 'llama-3.3', url: '', apiKey: '', supportsTools: true }
    expect(changedOrgModelFields(teamModel, values)).toEqual({})
    expect(changedOrgModelFields(teamModel, { ...values, name: ' Renamed ', supportsTools: false })).toEqual({
      name: 'Renamed',
      toolUsage: false,
    })
    expect(changedOrgModelFields(teamModel, { ...values, model: ' llama-4 ' })).toEqual({ model: 'llama-4' })
  })

  it('saves a rename as a PATCH of the name only, and says when the form is dirty', async () => {
    const { result, harness, onSaved, onDirtyChange } = renderEditor()
    act(() => result.current.state.form.setValue('name', 'Renamed', { shouldDirty: true }))
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    act(() => result.current.submit(result.current.state.form.getValues()))
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({ method: 'PATCH', path: 'admin/org-models/model-1', body: { name: 'Renamed' } }),
    ])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('sends nothing for no change', async () => {
    const { result, harness, onSaved } = renderEditor()
    act(() => result.current.submit(result.current.state.form.getValues()))
    await flush()
    expect(writes(harness.requests)).toEqual([])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('keeps the form and the diff on the opened model when a refetch brings another admin’s rename', async () => {
    const { result, rerender, harness } = renderEditor()
    rerender({ model: { ...teamModel, name: 'Their name', updatedAt: '2026-11-02T00:00:00.000Z' } })
    expect(result.current.state.form.getValues('name')).toBe('Team Llama')
    act(() => result.current.state.changeSupportsTools(false))
    act(() => result.current.submit(result.current.state.form.getValues()))
    await flush()
    expect(writes(harness.requests)).toEqual([expect.objectContaining({ method: 'PATCH', body: { toolUsage: false } })])
  })

  it('turns tools off when the test finds them unsupported, on the server with the stored key', async () => {
    const backend = modelBackend((request) =>
      request.path === 'admin/org-models/test' ? { body: { ok: true, toolSupport: 'unsupported' } } : undefined,
    )
    const { result, harness } = renderEditor(backend)
    act(() => result.current.state.testConnection())
    await flush()
    expect(harness.requests.filter((request) => request.path === 'admin/org-models/test')).toEqual([
      expect.objectContaining({ method: 'POST', body: { providerConnectionId: 'conn-1', model: 'llama-3.3' } }),
    ])
    expect(result.current.state.form.getValues('supportsTools')).toBe(false)
    expect(result.current.state.connection).toMatchObject({ status: 'success', toolSupport: 'unsupported' })
  })

  it('shows a failed test by its reason, never a body', async () => {
    const backend = modelBackend((request) =>
      request.path === 'admin/org-models/test' ? { body: { ok: false, reason: 'auth' } } : undefined,
    )
    const { result } = renderEditor(backend)
    act(() => result.current.state.testConnection())
    await flush()
    expect(result.current.state.connection).toMatchObject({ status: 'error', error: 'The key was refused' })
  })

  it('drops a test answer that lands after the admin picked another model', async () => {
    const held = Promise.withResolvers<FakeReply>()
    const backend = modelBackend((request) => (request.path === 'admin/org-models/test' ? held.promise : undefined))
    const { result } = renderEditor(backend)
    act(() => result.current.state.testConnection())
    act(() => result.current.state.selectModel('qwen-3'))
    await act(async () => {
      held.resolve({ body: { ok: true, toolSupport: 'unsupported' } })
    })
    await flush()
    expect(result.current.state.form.getValues('supportsTools')).toBe(true)
    expect(result.current.state.connection.status).toBe('idle')
  })

  it('keeps Save off after a model id change until a test passes for that id', async () => {
    const { result } = renderEditor()
    act(() => result.current.state.selectModel('qwen-3'))
    expect(result.current.state.isSaveDisabled).toBe(true)
    act(() => result.current.state.testConnection())
    await flush()
    expect(result.current.state.isSaveDisabled).toBe(false)
    act(() => result.current.state.form.setValue('name', 'Renamed', { shouldDirty: true }))
    expect(result.current.state.isSaveDisabled).toBe(false)
  })

  it('reads the catalog once while it reads, and again on each opening after a refusal', async () => {
    const state = { refuse: true }
    const backend = modelBackend((request) =>
      request.path === 'admin/org-models/catalog' && state.refuse ? { body: { ok: false, reason: 'auth' } } : undefined,
    )
    const { result, harness } = renderEditor(backend)
    const reads = () => harness.requests.filter((request) => request.path === 'admin/org-models/catalog')
    act(() => result.current.state.loadCatalog())
    await flush()
    expect(result.current.state.catalogError).toBe('The key was refused')
    state.refuse = false
    act(() => result.current.state.loadCatalog())
    await flush()
    expect(reads()).toHaveLength(2)
    expect(result.current.state.catalogError).toBeNull()
    act(() => result.current.state.loadCatalog())
    await flush()
    expect(reads()).toHaveLength(2)
  })

  it('sends prices only when a price field changed, whole, and visibility only when changed', () => {
    const values = { name: 'Team Llama', model: 'llama-3.3', url: '', apiKey: '', supportsTools: true }
    const extras = { visibility: 'members' as const, prices: { input: '2', output: '8', cacheRead: '0.5' } }
    expect(changedOrgModelFields(pricedModel, values, extras)).toEqual({})
    expect(
      changedOrgModelFields(pricedModel, values, { ...extras, prices: { ...extras.prices, input: ' 3 ' } }),
    ).toEqual({ prices: { input: 3, output: 8, cacheRead: 0.5 } })
    expect(
      changedOrgModelFields(pricedModel, values, { ...extras, prices: { ...extras.prices, cacheRead: '' } }),
    ).toEqual({ prices: { input: 2, output: 8, cacheRead: null } })
    expect(changedOrgModelFields(pricedModel, values, { ...extras, visibility: 'everyone' })).toEqual({
      visibility: 'everyone',
    })
  })

  it("never sends the old id's untouched prices with a changed model id, only prices the admin edited", () => {
    const values = { name: 'Team Llama', model: 'llama-4', url: '', apiKey: '', supportsTools: true }
    const extras = { visibility: 'members' as const, prices: { input: '2', output: '8', cacheRead: '0.5' } }
    expect(changedOrgModelFields(pricedModel, values, extras)).toEqual({ model: 'llama-4' })
    expect(changedOrgModelFields(pricedModel, values, { ...extras, prices: { ...extras.prices, input: '3' } })).toEqual(
      { model: 'llama-4', prices: { input: 3, output: 8, cacheRead: 0.5 } },
    )
  })

  it('prefills the prices and visibility, and saves a price edit as a PATCH of the prices only', async () => {
    const { result, harness, onSaved, onDirtyChange } = renderEditor(modelBackend(), pricedModel)
    expect(result.current.extras).toEqual({
      visibility: 'members',
      prices: { input: '2', output: '8', cacheRead: '0.5' },
    })
    expect(result.current.state.isSaveDisabled).toBe(true)
    act(() => result.current.setPrice('output', '9'))
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    expect(result.current.state.isSaveDisabled).toBe(false)
    act(() => result.current.submit(result.current.state.form.getValues()))
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        path: 'admin/org-models/model-1',
        body: { prices: { input: 2, output: 9, cacheRead: 0.5 } },
      }),
    ])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('saves a visibility change alone, and is clean again once it is changed back', async () => {
    const { result, harness, onDirtyChange } = renderEditor()
    act(() => result.current.setVisibility('everyone'))
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    act(() => result.current.setVisibility('members'))
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    act(() => result.current.setVisibility('everyone'))
    act(() => result.current.submit(result.current.state.form.getValues()))
    await flush()
    expect(writes(harness.requests)).toEqual([expect.objectContaining({ body: { visibility: 'everyone' } })])
  })

  it('keeps Save off for a price that cannot be sent, such as a model with no price row given one price', () => {
    const { result } = renderEditor()
    act(() => result.current.setPrice('input', '1'))
    expect(result.current.state.isSaveDisabled).toBe(true)
    act(() => result.current.setPrice('output', '2'))
    expect(result.current.state.isSaveDisabled).toBe(false)
  })

  it('lets Save through for a cache read price written with an exponent', () => {
    const { result } = renderEditor()
    act(() => result.current.setPrice('input', '1'))
    act(() => result.current.setPrice('output', '2'))
    act(() => result.current.setPrice('cacheRead', '1e-3'))
    expect(result.current.state.isSaveDisabled).toBe(false)
  })

  it('locks the model id on a Tinfoil row only', () => {
    expect(renderEditor().result.current.isModelLocked).toBe(false)
    const tinfoil = renderEditor(modelBackend(), { ...teamModel, provider: 'tinfoil' })
    expect(tinfoil.result.current.isModelLocked).toBe(true)
  })

  it('edits a model with no connection without reading its catalog', async () => {
    const row: OrgModel = { ...teamModel, providerConnectionId: null, connectionName: null, provider: null }
    const { result, harness } = renderEditor(modelBackend(), row)
    act(() => result.current.state.loadCatalog())
    await flush()
    expect(harness.requests.filter((request) => request.path === 'admin/org-models/catalog')).toEqual([])
  })
})
