/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  isSelectedMemoryProvider,
  memoryProviderForUrl,
  pickMemoryConnection,
  sameMemoryAddress,
  toMemoryConnections,
} from './selection'

const connection = (id: string, createdAt: string, enabled = true, connected = false) => ({
  id,
  createdAt,
  enabled,
  connected,
})

describe('memory provider selection', () => {
  it('names a provider by its saved address', () => {
    expect(memoryProviderForUrl('https://api.hindsight.vectorize.io/mcp/bank/')).toBe(
      'mcp:https://api.hindsight.vectorize.io/mcp/bank/',
    )
  })

  it('treats addresses that differ by one trailing slash as the same', () => {
    expect(sameMemoryAddress('https://mcp.mem0.ai/mcp', 'https://mcp.mem0.ai/mcp/')).toBe(true)
    expect(sameMemoryAddress('mcp:https://mcp.mem0.ai/mcp/', memoryProviderForUrl('https://mcp.mem0.ai/mcp'))).toBe(
      true,
    )
    expect(sameMemoryAddress('https://mcp.mem0.ai/mcp', 'https://mcp.mem0.ai/other')).toBe(false)
    expect(
      sameMemoryAddress('https://api.hindsight.vectorize.io/mcp/a/', 'https://api.hindsight.vectorize.io/mcp/b/'),
    ).toBe(false)
    expect(sameMemoryAddress('builtin', 'mcp:https://mcp.mem0.ai/mcp/')).toBe(false)
    // Only the path slash is dropped; a slash inside a query is part of the address.
    expect(sameMemoryAddress('https://x.example/mcp/?a=1', 'https://x.example/mcp?a=1')).toBe(true)
    expect(sameMemoryAddress('https://x.example/mcp?scope=work', 'https://x.example/mcp?scope=work/')).toBe(false)
  })

  it('reads only the exact `builtin` value as Built-in', () => {
    expect(isSelectedMemoryProvider('builtin')).toBe(true)
    expect(isSelectedMemoryProvider('builtin/')).toBe(false)
    expect(isSelectedMemoryProvider('mcp:https://mcp.mem0.ai/mcp/', 'https://mcp.mem0.ai/mcp')).toBe(true)
    expect(isSelectedMemoryProvider('builtin', 'https://mcp.mem0.ai/mcp')).toBe(false)
  })

  it('picks the oldest enabled and connected connection, else the oldest', () => {
    const oldest = connection('b', '2026-12-01 10:00:00')
    const newer = connection('a', '2026-12-01 11:00:00', true, true)
    const newest = connection('c', '2026-12-01 12:00:00', true, true)
    expect(pickMemoryConnection([newest, oldest, newer])).toBe(newer)
    expect(pickMemoryConnection([newest, connection('d', '2026-12-01 09:00:00', false, true)])).toBe(newest)
    expect(pickMemoryConnection([newer, { ...oldest, connected: true, enabled: false }])?.id).toBe('a')
    expect(pickMemoryConnection([{ ...newer, connected: false }, oldest])).toBe(oldest)
    expect(
      pickMemoryConnection([connection('z', '2026-12-01 10:00:00'), connection('y', '2026-12-01 10:00:00')])?.id,
    ).toBe('y')
    expect(pickMemoryConnection([])).toBeUndefined()
  })

  it('counts only enabled = 1 as enabled and only a client dialed at the saved URL as connected', () => {
    const url = 'https://mcp.mem0.ai/mcp/'
    const row = (id: string, enabled: number | null) => ({ id, url, createdAt: null, enabled })
    const live = [
      { id: 'one', url },
      { id: 'unset', url },
      { id: 'edited', url: 'https://mcp.mem0.ai/mcp' },
    ]
    expect(toMemoryConnections([row('one', 1), row('unset', null), row('off', 0), row('edited', 1)], live)).toEqual([
      { ...row('one', 1), enabled: true, connected: true },
      { ...row('unset', null), enabled: false, connected: true },
      { ...row('off', 0), enabled: false, connected: false },
      { ...row('edited', 1), enabled: true, connected: false },
    ])
  })
})
