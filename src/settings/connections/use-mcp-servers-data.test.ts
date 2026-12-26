/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onlineManager } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createMcpServerWithCredentials, getRemoteMcpServers } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { mcpSecretsTable } from '@/db/tables'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { getClock } from '@/testing-library'
import { useMcpServersData } from './use-mcp-servers-data'

const settle = () =>
  act(async () => {
    await getClock().runAllAsync()
  })

describe('useMcpServersData', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    await createMcpServerWithCredentials(
      getDb(),
      { id: 'server', name: 'Server', type: 'http', url: 'https://mcp.example.com/mcp', enabled: 1 },
      { type: 'bearer', token: 'saved-token' },
    )
  })

  it('lists no server until its saved credential is known', async () => {
    const db = getDb()
    // Every select runs through this prototype. Only the read of the credentials table is held back.
    const secretsQuery = db.select().from(mcpSecretsTable)
    const selectPrototype: typeof secretsQuery = Object.getPrototypeOf(secretsQuery)
    const execute = selectPrototype.execute
    const credentialsRead = Promise.withResolvers<void>()
    const executeSpy = spyOn(selectPrototype, 'execute').mockImplementation(async function (this: typeof secretsQuery) {
      if (this.toSQL().sql.includes('mcp_secrets')) {
        await credentialsRead.promise
      }
      return execute.call(this)
    })

    try {
      const { result } = renderHook(() => useMcpServersData(db, []), { wrapper: createQueryTestWrapper() })
      await settle()
      expect(result.current.servers).toEqual([])
      expect(result.current.areServersReady).toBe(false)

      credentialsRead.resolve()
      await settle()
      expect(result.current.servers.map(({ id }) => id)).toEqual(['server'])
      expect(result.current.areServersReady).toBe(true)
      expect(result.current.credentialsById).toEqual({ server: { type: 'bearer', bearerToken: 'saved-token' } })
    } finally {
      executeSpy.mockRestore()
    }
  })

  it('lists the servers when the page first opens offline', async () => {
    const db = getDb()
    const wrapper = createQueryTestWrapper()
    // The app reads the servers at startup, so they are already cached when the connection drops.
    wrapper.queryClient.setQueryData(['mcp-servers'], await getRemoteMcpServers(db))
    onlineManager.setOnline(false)

    try {
      const { result } = renderHook(() => useMcpServersData(db, []), { wrapper })
      await settle()
      expect(result.current.servers.map(({ id }) => id)).toEqual(['server'])
      expect(result.current.credentialsById).toEqual({ server: { type: 'bearer', bearerToken: 'saved-token' } })
    } finally {
      onlineManager.setOnline(true)
    }
  })
})
