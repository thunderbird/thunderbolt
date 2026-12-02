/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { memoryProviderForUrl, pickMemoryConnection } from './selection'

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
})
