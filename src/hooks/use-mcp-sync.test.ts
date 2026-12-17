/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { reconcileMcpServers } from './use-mcp-sync'

type ReconcileArgs = Parameters<typeof reconcileMcpServers>
type DesiredServer = ReconcileArgs[0][number]
type Target = ReconcileArgs[1]

const desiredServer = (id: string, overrides: Partial<DesiredServer> = {}): DesiredServer => ({
  id,
  name: id,
  url: `https://${id}.test/mcp`,
  type: 'http',
  enabled: true,
  ...overrides,
})

const target = (overrides: Partial<Target> = {}): Target => ({
  getServers: () => [],
  addServer: mock(async () => {}),
  removeServer: mock(() => {}),
  updateServer: mock(async () => {}),
  ...overrides,
})

describe('reconcileMcpServers', () => {
  it('registers every new server without waiting for an earlier one to connect', async () => {
    const slow = Promise.withResolvers<void>()
    const added: string[] = []
    const addServer = mock(async (server: { id: string }) => {
      added.push(server.id)
      if (server.id === 'slow') {
        await slow.promise
      }
    })
    const reconciling = reconcileMcpServers([desiredServer('slow'), desiredServer('gmail')], target({ addServer }))

    expect(added).toEqual(['slow', 'gmail'])
    slow.resolve()
    await reconciling
  })

  it('removes servers no longer desired and patches the ones that changed', async () => {
    const current = { id: 'a', name: 'a', url: 'https://a.test/mcp', type: 'http' as const, enabled: true }
    const gone = { ...current, id: 'gone', name: 'gone' }
    const mcp = target({ getServers: () => [current, gone] as ReturnType<Target['getServers']> })

    await reconcileMcpServers([desiredServer('a', { enabled: false })], mcp)

    expect(mcp.removeServer).toHaveBeenCalledWith('gone')
    expect(mcp.updateServer).toHaveBeenCalledWith({ ...current, enabled: false }, { forceRedial: false })
    expect(mcp.addServer).not.toHaveBeenCalled()
  })
})
