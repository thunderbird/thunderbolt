/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createSensitiveSummary, hasSensitiveRows } from './sensitive-summary'

describe('createSensitiveSummary', () => {
  it('counts each sensitive table, with origins only, once each', () => {
    const collector = createSensitiveSummary()
    const tables: Array<[string, unknown[]]> = [
      ['mcp_servers', [{ url: 'https://mcp.example.com/sse?token=x' }, { url: 'https://mcp.example.com/other' }]],
      ['models', [{ url: null }, { url: 'https://llm.example.com/v1' }, { url: 'not a url' }]],
      ['provider_connections', [{ id: 'a' }]],
      ['agents', [{ id: 'a' }, { id: 'b' }]],
      ['models_secrets', [{ id: 'a' }]],
      ['mcp_secrets', [{ id: 'a' }]],
      ['agents_secrets', [{ id: 'a' }]],
      ['provider_connection_secrets', [{ id: 'a' }]],
      ['tasks', [{ id: 'a' }]],
    ]
    tables.forEach(([table, rows]) => collector.add(table, rows))
    const summary = collector.result()

    expect(summary).toEqual({
      mcpServers: { count: 2, origins: ['https://mcp.example.com'] },
      providerConnections: 1,
      modelsWithOwnUrl: { count: 2, origins: ['https://llm.example.com'] },
      agents: 2,
      secrets: 4,
    })
    expect(hasSensitiveRows(summary)).toBe(true)
  })

  it('lists each distinct origin once, and skips a URL that does not parse', () => {
    const collector = createSensitiveSummary()
    collector.add('mcp_servers', [
      { url: 'https://a.example.com/sse' },
      { url: 'https://a.example.com/other' },
      { url: 'not a url' },
      { url: 'https://b.example.com' },
    ])
    expect(collector.result().mcpServers).toEqual({
      count: 4,
      origins: ['https://a.example.com', 'https://b.example.com'],
    })
  })

  it('ignores rows that are not records', () => {
    const collector = createSensitiveSummary()
    collector.add('agents', [null, 'x'])
    expect(collector.result().agents).toBe(0)
    expect(hasSensitiveRows(collector.result())).toBe(false)
  })
})
