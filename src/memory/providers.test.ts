/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import {
  getMemoryMcpProvider,
  isValidMemoryMcpScope,
  memoryMcpProviders,
  memoryMcpServerUrl,
  memoryMcpTransportUrl,
  type MemoryMcpProvider,
} from './providers'

/** Return a valid sample MCP endpoint URL for any fixed, bank-scoped, or subdomain-scoped provider. */
const sampleEndpoint = (provider: MemoryMcpProvider): string =>
  provider.scope === 'none'
    ? provider.url
    : memoryMcpServerUrl(provider, provider.scope === 'bank' ? 'work-notes' : 'abcd2345')

test.each(memoryMcpProviders)('classifies $name by its trusted endpoint', (provider) => {
  const endpoint = sampleEndpoint(provider)
  expect(getMemoryMcpProvider(endpoint)?.id).toBe(provider.id)
  expect(getMemoryMcpProvider(`${endpoint}/?scope=read`)?.id).toBe(provider.id)
  const encoded = new URL(endpoint)
  encoded.pathname = '/%6dcp'
  expect(getMemoryMcpProvider(encoded.href)?.id).toBe(provider.id)
  encoded.pathname = '/alternate-memory-endpoint'
  expect(getMemoryMcpProvider(encoded.href)?.id).toBe(provider.id)
  expect(getMemoryMcpProvider(endpoint.replace('https:', 'http:'))).toBeUndefined()
  const attacker = new URL(endpoint)
  attacker.hostname += '.attacker.example'
  expect(getMemoryMcpProvider(attacker.href)).toBeUndefined()
})

test.each([
  null,
  undefined,
  '',
  'Supermemory',
  'https://example.com/mcp',
  'https://mcp.mem0.ai.attacker.example/mcp',
  'https://mcp.mem0.ai:8443/mcp',
  'https://solstone.me/mcp',
  'https://a.b.solstone.me/mcp',
  'https://abcd2345.solstone.me:8443/mcp',
  'http://abcd2345.solstone.me/mcp',
  'https://abcd2345.solstone.me.attacker.example/mcp',
])('does not classify an unrelated endpoint: %s', (url) => {
  expect(getMemoryMcpProvider(url)).toBeUndefined()
})

test('Hindsight requires one explicit, URL-safe bank; root and bank endpoints both gate as memory', () => {
  const provider = memoryMcpProviders.find(({ id }) => id === 'hindsight')!
  expect(memoryMcpServerUrl(provider, 'team-notes_42')).toBe('https://api.hindsight.vectorize.io/mcp/team-notes_42/')
  expect(getMemoryMcpProvider(memoryMcpServerUrl(provider, 'team-notes_42'))?.id).toBe('hindsight')
  for (const bank of ['', '../other', 'one/two', 'bank?token=secret', 'bank#fragment']) {
    expect(isValidMemoryMcpScope(provider, bank)).toBe(false)
    expect(() => memoryMcpServerUrl(provider, bank)).toThrow()
  }
})

test('solstone normalizes a solstone.me address, hostname, or HTTPS URL to its canonical endpoint', () => {
  const provider = memoryMcpProviders.find(({ id }) => id === 'solstone')!
  for (const input of [
    'abcd2345',
    'ABCD2345',
    'abcd2345.solstone.me',
    'abcd2345.solstone.me/mcp',
    'https://abcd2345.solstone.me',
    'https://abcd2345.solstone.me/mcp',
    'https://ABCD2345.solstone.me/mcp/',
  ]) {
    expect(isValidMemoryMcpScope(provider, input)).toBe(true)
    expect(memoryMcpServerUrl(provider, input)).toBe('https://abcd2345.solstone.me/mcp')
  }
  expect(getMemoryMcpProvider('https://abcd2345.solstone.me/mcp')?.id).toBe('solstone')
  for (const invalid of [
    '',
    'solstone.me',
    'https://solstone.me/mcp',
    'http://abcd2345.solstone.me/mcp',
    'https://abcd2345.solstone.me:8443/mcp',
    'https://a.b.solstone.me/mcp',
    'https://abcd2345.solstone.me/other',
    'https://abcd2345.solstone.me/mcp?token=secret',
    'https://abcd2345.solstone.me/mcp#frag',
    'https://user@abcd2345.solstone.me/mcp',
    'https://abcd2345.solstone.me.attacker.example/mcp',
    '//abcd2345.solstone.me/mcp',
    '../other',
  ]) {
    expect(isValidMemoryMcpScope(provider, invalid)).toBe(false)
    expect(() => memoryMcpServerUrl(provider, invalid)).toThrow()
  }
})

test('fixed providers use their documented endpoint without a scope suffix', () => {
  for (const provider of memoryMcpProviders.filter(
    (entry): entry is Extract<MemoryMcpProvider, { scope: 'none' }> => entry.scope === 'none',
  )) {
    expect(memoryMcpServerUrl(provider)).toBe(provider.url)
  }
})

test('Mem0 uses its canonical POST endpoint, including previously saved URLs', () => {
  const provider = memoryMcpProviders.find(
    (entry): entry is Extract<MemoryMcpProvider, { id: 'mem0' }> => entry.id === 'mem0',
  )!
  expect(memoryMcpServerUrl(provider)).toBe('https://mcp.mem0.ai/mcp/')
  expect(memoryMcpTransportUrl('https://mcp.mem0.ai/mcp')).toBe(provider.url)
  expect(memoryMcpTransportUrl('https://mcp.mem0.ai/mcp?scope=read')).toBe(`${provider.url}?scope=read`)
  expect(getMemoryMcpProvider('https://mcp.mem0.ai/mcp')?.id).toBe('mem0')
})

test.each([
  'https://mcp.mem0.ai/mcp/',
  'https://mcp.mem0.ai/other',
  'https://mcp.mem0.ai/%6dcp',
  'https://mcp.mem0.ai:8443/mcp',
  'http://mcp.mem0.ai/mcp',
  'https://mcp.mem0.ai.attacker.example/mcp',
  'https://api.getzep.com/mcp',
  'https://api.hindsight.vectorize.io/mcp/personal/',
])('does not rewrite unrelated or already canonical transport URLs: %s', (url) => {
  expect(memoryMcpTransportUrl(url)).toBe(url)
})
