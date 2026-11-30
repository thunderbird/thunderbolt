/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { orgMcpServersTable } from '@/db/tables'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { getOrgMcpServers } from './org-mcp-servers'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('getOrgMcpServers', () => {
  beforeEach(async () => {
    await resetTestDatabase()
  })

  it('reads every stored org MCP server by name', async () => {
    const db = getDb()
    await db.insert(orgMcpServersTable).values([
      { id: 'b', name: 'Wiki', type: 'sse', url: 'https://wiki.example.com/sse', viaProxy: 0 },
      { id: 'a', name: 'Docs', type: 'http', url: 'https://docs.example.com/mcp', viaProxy: 1 },
    ])
    expect(await getOrgMcpServers(db)).toEqual([
      { id: 'a', name: 'Docs', type: 'http', url: 'https://docs.example.com/mcp', viaProxy: 1 },
      { id: 'b', name: 'Wiki', type: 'sse', url: 'https://wiki.example.com/sse', viaProxy: 0 },
    ])
  })

  it('reads nothing when the org has none', async () => {
    expect(await getOrgMcpServers(getDb())).toEqual([])
  })
})
