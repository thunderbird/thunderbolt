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

const renderEditor = (respond: (request: FakeRequest) => FakeReply | Promise<FakeReply> = modelBackend()) => {
  const harness = createAdminTestHarness(respond)
  const onSaved = mock(() => {})
  const onDirtyChange = mock((_dirty: boolean) => {})
  const view = renderHook(
    (props: { model: OrgModel }) => useOrgModelEditState({ model: props.model, onSaved, onDirtyChange }),
    { wrapper: harness.wrapper, initialProps: { model: teamModel } },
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
})
