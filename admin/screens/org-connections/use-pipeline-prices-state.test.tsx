/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgDeploymentAgent } from '@shared/org-agents'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, type FakeReply, type FakeRequest, flush } from '../../test-utils'
import { useOrgDeploymentPipelines } from './use-org-deployment-pipelines'
import { usePipelinePricesState } from './use-pipeline-prices-state'

const hr: OrgDeploymentAgent = {
  id: 'hr-docs',
  name: 'HR Docs',
  description: null,
  enabled: true,
  allowedByEnv: true,
  prices: { input: 2, output: 8 },
}
const legal: OrgDeploymentAgent = { ...hr, id: 'legal', name: 'Legal', enabled: false, prices: null }

const typed = (input: string, output: string) => ({ input, output, cacheRead: '' })

/** The dialog state of `hr` on a backend whose list reads fail after the first save when `listFailsAfterSave`. */
const renderDialog = ({ listFailsAfterSave = false } = {}) => {
  let saved = false
  let storedHr = hr
  const harness = createAdminTestHarness((request: FakeRequest): FakeReply => {
    if (request.method === 'PATCH') {
      saved = true
      storedHr = { ...hr, ...(request.body as Partial<OrgDeploymentAgent>) }
      return { body: storedHr }
    }
    return listFailsAfterSave && saved ? { status: 500, body: {} } : { body: { items: [storedHr, legal] } }
  })
  let saves = 0
  // The list is mounted beside the dialog state, as the screen has it, so its cache entry is kept.
  const rendered = renderHook(
    ({ pipeline }: { pipeline: OrgDeploymentAgent }) => {
      useOrgDeploymentPipelines()
      return usePipelinePricesState(pipeline, () => saves++)
    },
    { wrapper: harness.wrapper, initialProps: { pipeline: hr } },
  )
  return { harness, saves: () => saves, ...rendered }
}

describe('usePipelinePricesState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('starts from the pipeline price, and cannot save what it opened with', () => {
    const { result } = renderDialog()
    expect(result.current.fields).toEqual(typed('2', '8'))
    expect(result.current.canSave).toBe(false)
    act(() => result.current.setFields(typed('2.00', '8')))
    expect(result.current.canSave).toBe(false)
  })

  it('keeps what is typed when the pipeline it was given changes underneath', () => {
    const { result, rerender } = renderDialog()
    act(() => result.current.setFields(typed('2', '9')))
    rerender({ pipeline: { ...hr, prices: { input: 2, output: 10 } } })
    expect(result.current.fields).toEqual(typed('2', '9'))
  })

  it.each([
    ['one price alone', typed('1', '')],
    ['a mistyped price', typed('1,5', '6')],
    ['both prices emptied', typed('', '')],
  ])('blocks saving %s', (_name, fields) => {
    const { harness, result } = renderDialog()
    act(() => result.current.setFields(fields))
    expect(result.current.isInvalid).toBe(true)
    expect(result.current.canSave).toBe(false)
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toEqual([])
  })

  it('sends only prices, caches the answer on that pipeline, and reports the save once', async () => {
    const { harness, result, saves } = renderDialog()
    act(() => result.current.setFields(typed('2', '9')))
    await act(async () => result.current.save())
    await flush()

    const patches = harness.requests.filter((request) => request.method === 'PATCH')
    expect(patches).toMatchObject([
      { path: 'admin/deployment-agents/hr-docs', body: { prices: { input: 2, output: 9 } } },
    ])
    expect(patches[0].body).not.toHaveProperty('enabled')
    expect(saves()).toBe(1)
    const cached = harness.queryClient.getQueryData<OrgDeploymentAgent[]>(adminQueryKeys.orgDeploymentAgents)!
    expect(cached.find((item) => item.id === 'hr-docs')?.prices).toEqual({ input: 2, output: 9 })
    expect(cached.find((item) => item.id === 'legal')).toEqual(legal)
  })

  it('sends one PATCH for two saves in the same tick', async () => {
    const { harness, result, saves } = renderDialog()
    act(() => result.current.setFields(typed('2', '9')))
    await act(async () => {
      result.current.save()
      result.current.save()
    })
    await flush()
    expect(harness.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1)
    expect(saves()).toBe(1)
  })

  it('keeps the saved price in the cache when the refetch after the save fails', async () => {
    const { harness, result, saves } = renderDialog({ listFailsAfterSave: true })
    act(() => result.current.setFields(typed('1', '3')))
    await act(async () => result.current.save())
    await flush()

    expect(saves()).toBe(1)
    const cached = harness.queryClient.getQueryData<OrgDeploymentAgent[]>(adminQueryKeys.orgDeploymentAgents)!
    expect(cached.find((item) => item.id === 'hr-docs')?.prices).toEqual({ input: 1, output: 3 })
  })
})
