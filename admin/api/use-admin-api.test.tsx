/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useConfigStore } from '@/api/config-store'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness } from '../test-utils'
import { AdminServerUnavailableError } from './admin-http'
import { useAdminApi } from './use-admin-api'

describe('useAdminApi', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('sends the admin API to the admin server the config names', async () => {
    const harness = createAdminTestHarness(() => ({ body: { items: [], nextCursor: null } }))
    const { result } = renderHook(useAdminApi, { wrapper: harness.wrapper })

    await result.current.members.list()

    expect(harness.requests.map((request) => request.path)).toEqual(['admin/members'])
  })

  it("says the admin server isn't configured when the config names none", async () => {
    const harness = createAdminTestHarness()
    useConfigStore.setState({ config: { ...useConfigStore.getState().config, adminApiUrl: null } })
    const { result } = renderHook(useAdminApi, { wrapper: harness.wrapper })

    const error = await result.current.members.list().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(AdminServerUnavailableError)
    expect((error as AdminServerUnavailableError).problem).toBe('not_configured')
    expect(harness.requests).toEqual([])
  })
})
