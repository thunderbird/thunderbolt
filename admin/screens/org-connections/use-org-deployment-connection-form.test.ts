/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgProviderConnection } from '@shared/org-connections'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, type FakeRequest, flush } from '../../test-utils'
import { useOrgDeploymentConnectionForm } from './use-org-deployment-connection-form'

const anthropic: OrgProviderConnection = {
  id: 'conn-anthropic',
  provider: 'anthropic',
  name: 'Anthropic',
  url: 'http://llm.internal:8080/',
  origin: 'deployment',
  enabled: true,
  credential: { set: true, last4: null },
  config: {},
  stops: { features: [], models: [] },
  createdAt: '2026-11-30T12:00:00.000Z',
  updatedAt: '2026-11-30T12:00:00.000Z',
}

const writes = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET')

const renderForm = (connection: OrgProviderConnection) => {
  const harness = createAdminTestHarness(() => ({ body: connection }))
  const onSaved = mock((_id: string) => {})
  const view = renderHook(() => useOrgDeploymentConnectionForm({ connection, onSaved, onDirty: () => {} }), {
    wrapper: harness.wrapper,
  })
  return { ...view, harness, onSaved }
}

type Form = { current: ReturnType<typeof useOrgDeploymentConnectionForm> }
const type = (result: Form, field: 'apiKey' | 'url', value: string) =>
  act(() => result.current.state.dispatch({ field, value }))

describe('useOrgDeploymentConnectionForm', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('sends only a typed key, never the name or the imported URL it opened with', async () => {
    const { result, harness, onSaved } = renderForm(anthropic)
    expect(result.current.state.valid).toBe(false)
    type(result, 'apiKey', ' sk-ant-rotated-0000 ')
    act(() => result.current.state.submit())
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        path: 'admin/org-connections/conn-anthropic',
        body: { apiKey: 'sk-ant-rotated-0000', expectedUrl: anthropic.url },
      }),
    ])
    expect(onSaved).toHaveBeenCalledWith('conn-anthropic')
  })

  it('drops every cached model catalog when a connection is saved', async () => {
    const { result, harness } = renderForm(anthropic)
    const invalidate = spyOn(harness.queryClient, 'invalidateQueries')
    type(result, 'apiKey', 'sk-ant-rotated-0000')
    act(() => result.current.state.submit())
    await flush()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminQueryKeys.orgModels.catalogs })
  })

  it('sends a changed URL with the key it needs', async () => {
    const { result, harness } = renderForm(anthropic)
    type(result, 'url', 'https://proxy.example.com')
    expect(result.current.state.valid).toBe(false)
    type(result, 'apiKey', 'sk-ant-rotated-0000')
    act(() => result.current.state.submit())
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({
        body: { url: 'https://proxy.example.com', apiKey: 'sk-ant-rotated-0000', expectedUrl: anthropic.url },
      }),
    ])
  })

  it('moves a keyless Haystack row to a new URL with no key, as the server allows', async () => {
    const haystack: OrgProviderConnection = {
      ...anthropic,
      id: 'conn-haystack',
      provider: 'haystack',
      name: 'Haystack',
      url: 'https://haystack.example.com/',
      credential: { set: false },
      config: { workspace: 'docs' },
    }
    const { result, harness } = renderForm(haystack)
    type(result, 'url', 'https://haystack2.example.com')
    expect(result.current.state.valid).toBe(true)
    act(() => result.current.state.submit())
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({
        path: 'admin/org-connections/conn-haystack',
        body: { url: 'https://haystack2.example.com' },
      }),
    ])
  })

  it('still needs a key to move a Haystack row that has one', () => {
    const { result } = renderForm({
      ...anthropic,
      id: 'conn-haystack',
      provider: 'haystack',
      name: 'Haystack',
      url: 'https://haystack.example.com/',
      credential: { set: true, last4: null },
      config: { workspace: 'docs' },
    })
    type(result, 'url', 'https://haystack2.example.com')
    expect(result.current.state.valid).toBe(false)
  })

  it('takes no URL, and has no test, where the env gave none and admins cannot create the provider', () => {
    const { result } = renderForm({ ...anthropic, id: 'conn-exa', provider: 'exa', name: 'Exa' })
    expect(result.current.state.definition.requiresUrl).toBe(false)
    expect(result.current.test).toBeUndefined()
  })

  it('tests Anthropic on the stored connection with the typed key and the URL the form opened with', async () => {
    const { result, harness } = renderForm(anthropic)
    type(result, 'apiKey', 'sk-ant-rotated-0000')
    const test = result.current.test
    expect(test).toBeDefined()
    act(() => test?.run())
    await flush()
    expect(writes(harness.requests)).toEqual([
      expect.objectContaining({
        path: 'admin/org-connections/test',
        body: {
          provider: 'anthropic',
          connectionId: 'conn-anthropic',
          apiKey: 'sk-ant-rotated-0000',
          expectedUrl: anthropic.url,
        },
      }),
    ])
  })
})
