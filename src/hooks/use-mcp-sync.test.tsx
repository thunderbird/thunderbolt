/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMcpServer } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { mcpServersTable, orgMcpServersTable } from '@/db/tables'
import { MCPProvider, type MCPClient } from '@/lib/mcp-provider'
import type { MCPTransportType } from '@/lib/mcp-transport'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import '@testing-library/jest-dom'
import { cleanup, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { ReactNode } from 'react'
import { toDesiredServers, useMcpSync } from './use-mcp-sync'

type Connect = { id: string; url: string; type: MCPTransportType; org?: { viaProxy: boolean } }

const connects: Connect[] = []
const createClient = mock(
  async (id: string, url: string, type: MCPTransportType, org?: { viaProxy: boolean }): Promise<MCPClient> => {
    connects.push({ id, url, type, ...(org ? { org } : {}) })
    return { tools: async () => ({}), close: () => {} }
  },
)

const Wrapper = ({ children }: { children: ReactNode }) => (
  <MCPProvider createClient={createClient}>{children}</MCPProvider>
)

/** Shows what the provider holds, one line per server. */
const Probe = () => {
  const { servers } = useMcpSync()
  return (
    <ul>
      {servers.map((server) => (
        <li key={server.id}>{`${server.id}:${server.org ? `org:${server.org.viaProxy}` : 'member'}`}</li>
      ))}
    </ul>
  )
}

const tables = ['mcp_servers', 'org_mcp_servers']
const orgRow = { id: 'org-1', name: 'Docs', type: 'http' as const, url: 'https://docs.example.com/mcp', viaProxy: 1 }

describe('useMcpSync', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
    connects.length = 0
    createClient.mockClear()
  })

  afterEach(() => {
    cleanup()
  })

  it("joins the org's servers to the member's, and connects them through the proxy", async () => {
    await createMcpServer(getDb(), {
      id: 'mine',
      name: 'Mine',
      type: 'http',
      url: 'https://mine.example.com/mcp',
      enabled: 1,
    })
    await getDb().insert(orgMcpServersTable).values(orgRow)
    renderWithReactivity(<Probe />, { tables, wrapper: Wrapper })

    await waitForElement(() => screen.queryByText('org-1:org:true'))
    expect(screen.getByText('mine:member')).toBeInTheDocument()
    await waitForElement(() => (connects.length === 2 ? document.body : null))
    expect(connects).toContainEqual({ id: 'org-1', url: orgRow.url, type: 'http', org: { viaProxy: true } })
    expect(connects).toContainEqual({ id: 'mine', url: 'https://mine.example.com/mcp', type: 'http' })
  })

  it('removes an org server the org no longer lists, and keeps the member servers', async () => {
    await createMcpServer(getDb(), {
      id: 'mine',
      name: 'Mine',
      type: 'http',
      url: 'https://mine.example.com/mcp',
      enabled: 1,
    })
    await getDb().insert(orgMcpServersTable).values(orgRow)
    const { triggerChange } = renderWithReactivity(<Probe />, { tables, wrapper: Wrapper })
    await waitForElement(() => screen.queryByText('org-1:org:true'))

    await getDb().delete(orgMcpServersTable)
    triggerChange(['org_mcp_servers'])

    await waitForElement(() => (screen.queryByText('org-1:org:true') ? null : document.body))
    expect(screen.queryByText('org-1:org:true')).not.toBeInTheDocument()
    expect(screen.getByText('mine:member')).toBeInTheDocument()
  })

  it('redials an org server when its key is added or cleared, though its URL is the same', async () => {
    await getDb().insert(orgMcpServersTable).values(orgRow)
    const { triggerChange } = renderWithReactivity(<Probe />, { tables, wrapper: Wrapper })
    await waitForElement(() => screen.queryByText('org-1:org:true'))
    await waitForElement(() => (connects.length === 1 ? document.body : null))

    await getDb().update(orgMcpServersTable).set({ viaProxy: 0 }).where(eq(orgMcpServersTable.id, 'org-1'))
    triggerChange(['org_mcp_servers'])

    await waitForElement(() => screen.queryByText('org-1:org:false'))
    await waitForElement(() => (connects.length === 2 ? document.body : null))
    expect(connects.at(-1)).toEqual({ id: 'org-1', url: orgRow.url, type: 'http', org: { viaProxy: false } })
  })
})

describe('useMcpSync while a connect is pending', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  it('removes an org server dropped while an earlier reconcile was still adding it', async () => {
    const gate = Promise.withResolvers<void>()
    const slowClient = mock(async (id: string): Promise<MCPClient> => {
      if (id === 'mine') {
        await gate.promise
      }
      return { tools: async () => ({}), close: () => {} }
    })
    const SlowWrapper = ({ children }: { children: ReactNode }) => (
      <MCPProvider createClient={slowClient}>{children}</MCPProvider>
    )
    await createMcpServer(getDb(), {
      id: 'mine',
      name: 'Mine',
      type: 'http',
      url: 'https://mine.example.com/mcp',
      enabled: 1,
    })
    await getDb().insert(orgMcpServersTable).values(orgRow)
    const { triggerChange } = renderWithReactivity(<Probe />, { tables, wrapper: SlowWrapper })
    // The first reconcile is held in the member server's connect, before it reaches the org one.
    await waitForElement(() => screen.queryByText('mine:member'))
    await waitForElement(() => (slowClient.mock.calls.length === 1 ? document.body : null))

    await getDb().delete(orgMcpServersTable)
    triggerChange(['org_mcp_servers'])
    await waitForElement(() => null, 200)
    expect(screen.queryByText('org-1:org:true')).not.toBeInTheDocument()
    gate.resolve()

    // The first run, resumed, added the org server: the second must take it away again.
    await waitForElement(() => (slowClient.mock.calls.some(([id]) => id === 'org-1') ? document.body : null))
    await waitForElement(() => (screen.queryByText('org-1:org:true') ? null : document.body))
    expect(screen.queryByText('org-1:org:true')).not.toBeInTheDocument()
    expect(screen.getByText('mine:member')).toBeInTheDocument()
  })

  it('enables a server switched on while an earlier connect was still pending', async () => {
    const gate = Promise.withResolvers<void>()
    const slowClient = mock(async (id: string): Promise<MCPClient> => {
      if (id === 'slow') {
        await gate.promise
      }
      return { tools: async () => ({}), close: () => {} }
    })
    const SlowWrapper = ({ children }: { children: ReactNode }) => (
      <MCPProvider createClient={slowClient}>{children}</MCPProvider>
    )
    await createMcpServer(getDb(), {
      id: 'slow',
      name: 'Slow',
      type: 'http',
      url: 'https://slow.example.com/mcp',
      enabled: 1,
    })
    await createMcpServer(getDb(), {
      id: 'off',
      name: 'Off',
      type: 'http',
      url: 'https://off.example.com/mcp',
      enabled: 0,
    })
    const { triggerChange } = renderWithReactivity(<Probe />, { tables, wrapper: SlowWrapper })
    // The first run is held in the first server's connect, before it adds the disabled one.
    await waitForElement(() => (slowClient.mock.calls.length === 1 ? document.body : null))

    await getDb().update(mcpServersTable).set({ enabled: 1 }).where(eq(mcpServersTable.id, 'off'))
    triggerChange(['mcp_servers'])
    await waitForElement(() => null, 200)
    gate.resolve()

    // The first run adds it disabled; the second must find it, though no render shows it yet, and enable it.
    await waitForElement(() => (slowClient.mock.calls.some(([id]) => id === 'off') ? document.body : null))
    expect(slowClient.mock.calls.map(([id]) => id)).toContain('off')
  })

  it('switches a server off at once while an unrelated connect is still pending', async () => {
    const gate = Promise.withResolvers<void>()
    const slowClient = mock(async (id: string): Promise<MCPClient> => {
      if (id === 'slow') {
        await gate.promise
      }
      return { tools: async () => ({}), close: () => {} }
    })
    const SlowWrapper = ({ children }: { children: ReactNode }) => (
      <MCPProvider createClient={slowClient}>{children}</MCPProvider>
    )
    const EnabledProbe = () => {
      const { servers } = useMcpSync()
      return (
        <ul>
          {servers.map((server) => (
            <li key={server.id}>{`${server.id}:${server.enabled}`}</li>
          ))}
        </ul>
      )
    }
    for (const id of ['slow', 'other']) {
      await createMcpServer(getDb(), { id, name: id, type: 'http', url: `https://${id}.example.com/mcp`, enabled: 1 })
    }
    const { triggerChange } = renderWithReactivity(<EnabledProbe />, { tables, wrapper: SlowWrapper })
    await waitForElement(() => screen.queryByText('other:true'))
    expect(screen.getByText('other:true')).toBeInTheDocument()

    await getDb().update(mcpServersTable).set({ enabled: 0 }).where(eq(mcpServersTable.id, 'other'))
    triggerChange(['mcp_servers'])

    // The slow connect is still held: the switch-off must not wait for it.
    await waitForElement(() => screen.queryByText('other:false'))
    expect(screen.getByText('other:false')).toBeInTheDocument()
    gate.resolve()
  })
})

describe('toDesiredServers', () => {
  const memberRow: NonNullable<Parameters<typeof toDesiredServers>[0]>[number] = {
    id: 'mine',
    name: 'Mine',
    type: 'http',
    url: 'https://mine.example.com/mcp',
    enabled: 1,
    command: null,
    args: null,
    deletedAt: null,
    userId: null,
    createdAt: null,
    updatedAt: null,
  }

  it('waits for both tables, so neither half removes the other', () => {
    expect(toDesiredServers(undefined, [orgRow])).toBeNull()
    expect(toDesiredServers([memberRow], undefined)).toBeNull()
  })

  it('keeps member servers as stored and turns every org server on', () => {
    expect(toDesiredServers([{ ...memberRow, enabled: 0 }], [{ ...orgRow, viaProxy: 0 }])).toEqual([
      { id: 'mine', name: 'Mine', url: 'https://mine.example.com/mcp', type: 'http', enabled: false },
      { id: 'org-1', name: 'Docs', url: orgRow.url, type: 'http', enabled: true, org: { viaProxy: false } },
    ])
  })
})
