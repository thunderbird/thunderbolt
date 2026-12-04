/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createSensitiveSummary, hasSensitiveRows, maxShownOriginLength, shownOriginCount } from './sensitive-summary'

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
      mcpServers: { count: 2, origins: ['https://mcp.example.com'], otherCount: 0 },
      providerConnections: 1,
      modelsWithOwnUrl: { count: 2, origins: ['https://llm.example.com'], otherCount: 0 },
      agents: 2,
      secrets: 4,
    })
    expect(hasSensitiveRows(summary)).toBe(true)
  })

  it('names only the first few origins and counts the other rows exactly, holding no more however many there are', () => {
    const collector = createSensitiveSummary()
    const servers = Array.from({ length: 2000 }, (_, n) => ({ url: `https://${'a'.repeat(50)}${n}.example.com/sse` }))
    // Repeats of a named origin are listed once and never counted as others.
    collector.add('mcp_servers', [{ url: servers[0].url }, ...servers])
    const { mcpServers } = collector.result()
    expect(mcpServers.count).toBe(2001)
    expect(mcpServers.origins).toHaveLength(shownOriginCount)
    expect(mcpServers.origins[0]).toBe(new URL(servers[0].url).origin)
    expect(mcpServers.otherCount).toBe(2000 - shownOriginCount)
  })

  it('counts an origin too long to name among the others instead of holding it', () => {
    const collector = createSensitiveSummary()
    const longHost = `https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.example`
    collector.add('models', [{ url: `${longHost}/v1` }, { url: 'https://llm.example.com/v1' }])
    const { modelsWithOwnUrl } = collector.result()
    expect(new URL(longHost).origin.length).toBeGreaterThan(maxShownOriginLength)
    expect(modelsWithOwnUrl).toEqual({ count: 2, origins: ['https://llm.example.com'], otherCount: 1 })
  })

  it('names an origin of exactly the longest length, and counts one a character longer', () => {
    /** An `https` URL whose origin is `length` characters. */
    const urlWithOrigin = (length: number) =>
      `https://${'a'.repeat(length - 'https://'.length - '.example'.length)}.example/v1`
    const collector = createSensitiveSummary()
    collector.add('models', [
      { url: urlWithOrigin(maxShownOriginLength) },
      { url: urlWithOrigin(maxShownOriginLength + 1) },
    ])
    const { modelsWithOwnUrl } = collector.result()
    expect(modelsWithOwnUrl.origins.map((origin) => origin.length)).toEqual([maxShownOriginLength])
    expect(modelsWithOwnUrl.otherCount).toBe(1)
  })

  it('counts as others only the rows whose origin it leaves out, not every row past the ones it names', () => {
    const collector = createSensitiveSummary()
    const named = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ url: `https://${name}.example.com` }))
    // A repeat of a named origin and a URL that doesn't parse are neither named nor others.
    collector.add('mcp_servers', [
      ...named,
      { url: 'https://a.example.com/other' },
      { url: 'not a url' },
      { url: 'https://f.example.com' },
    ])
    const { mcpServers } = collector.result()
    expect(mcpServers.count).toBe(8)
    expect(mcpServers.otherCount).toBe(1)
    expect(mcpServers.count - mcpServers.origins.length).not.toBe(mcpServers.otherCount)
  })

  it('ignores rows that are not records', () => {
    const collector = createSensitiveSummary()
    collector.add('agents', [null, 'x'])
    expect(collector.result().agents).toBe(0)
    expect(hasSensitiveRows(collector.result())).toBe(false)
  })
})
