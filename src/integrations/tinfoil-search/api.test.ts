/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, it } from 'bun:test'
import { createTinfoilWebApi } from './api'
import { createTinfoilToolCaller, type TinfoilToolResult } from './transport'
import { SearchConnectionChangedError } from '@/integrations/standalone-search/eligibility'
import { createConfigs } from '@/integrations/thunderbolt-pro/tools'
import { createMockHttpClient } from '@/test-utils/http-client'
import type { SourceMetadata } from '@/types/source'
import { TinfoilReauthorizationError } from '@/lib/tinfoil-auth'

it('normalizes MCP results into ordinary search citations and fetch_content sources', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const api = createTinfoilWebApi(
    async () => 'test-key',
    async (name, args) => {
      calls.push({ name, args })
      return {
        structuredContent:
          name === 'search'
            ? {
                results: [
                  {
                    title: 'Evidence',
                    url: 'https://example.com/page',
                    content: 'A fact',
                    published_date: '2026-01-01',
                  },
                ],
              }
            : { pages: [{ url: 'https://example.com/page', content: 'Full page evidence' }] },
      }
    },
  )
  const sources: SourceMetadata[] = []
  const tools = createConfigs(createMockHttpClient(), sources, api)
  const search = await tools[0].execute({ query: 'test', max_results: 100 })
  expect(search).toMatchObject([{ pageUrl: 'https://example.com/page', sourceIndex: 1, snippet: 'A fact' }])
  expect(sources).toMatchObject([{ url: 'https://example.com/page', index: 1, title: 'Evidence', toolName: 'search' }])
  const page = await tools[1].execute({ url: 'https://example.com/page', max_length: 4 })
  expect(page).toMatchObject({ text: 'Full', isTruncated: true, sourceIndex: 1 })
  expect(sources).toHaveLength(1)
  expect(calls).toEqual([
    { name: 'search', args: { query: 'test', max_results: 30, content_mode: 'highlights' } },
    { name: 'fetch', args: { urls: ['https://example.com/page'] } },
  ])
})

it('supports text-encoded MCP payloads and empty filtered results', async () => {
  const api = createTinfoilWebApi(
    async () => '',
    async () => ({ content: [{ type: 'text', text: '{"results":[]}' }] }),
  )
  expect(await api.search({ query: 'test', max_results: 1 }, createMockHttpClient())).toEqual([])
})

it('surfaces tool failures and never presents an error as search evidence', async () => {
  const api = createTinfoilWebApi(
    async () => '',
    async () => ({ isError: true, content: [{ type: 'text', text: 'sensitive upstream details' }] }),
  )
  await expect(api.search({ query: 'test', max_results: 1 }, createMockHttpClient())).rejects.toThrow(
    'Tinfoil web search failed',
  )
})

it.each([
  [
    'lost trust',
    Object.assign(new Error('attestation error: failed to read the response'), { category: 'attestation' }),
    "Couldn't verify the secure AI connection. This is usually temporary — try again in a moment.",
  ],
  [
    'an expired sign-in',
    new TinfoilReauthorizationError(),
    'Your Tinfoil connection has expired. Reconnect Tinfoil in Settings → Connections.',
  ],
  [
    'any other failure',
    new Error('MCP error -32001: Request timed out'),
    'Tinfoil web search failed. Check your connection and subscription, then try again.',
  ],
])('replaces the technical error of %s with a translatable message', async (_, cause, message) => {
  const api = createTinfoilWebApi(
    async () => '',
    async () => {
      throw cause
    },
  )
  const search = api.search({ query: 'test', max_results: 1 }, createMockHttpClient())
  await expect(search).rejects.toMatchObject({ message, cause })
  await expect(api.fetchContent({ url: 'https://example.com' }, createMockHttpClient())).rejects.toThrow(message)
})

it('says to start a new turn when the search provider changes during a call', async () => {
  const getApiKey = async () => {
    throw new SearchConnectionChangedError()
  }
  const call = createTinfoilToolCaller(getApiKey, {
    acquire: async () => ({ fetch: globalThis.fetch, baseURL: 'https://websearch.example' }),
    evict: () => {},
  })
  const api = createTinfoilWebApi(getApiKey, call)
  await expect(api.search({ query: 'test', max_results: 1 }, createMockHttpClient())).rejects.toThrow(
    'Search provider changed or was disconnected. Start a new turn to use the current provider.',
  )
})

it.each<TinfoilToolResult>([
  { structuredContent: { results: 'none' } },
  { content: [{ type: 'text', text: 'not JSON' }] },
  {},
])('hides parser errors when Tinfoil answers with %j', async (result) => {
  const api = createTinfoilWebApi(
    async () => '',
    async () => result,
  )
  await expect(api.search({ query: 'test', max_results: 1 }, createMockHttpClient())).rejects.toThrow(
    'Tinfoil web search failed',
  )
})

it('drops unsafe source URLs without discarding valid hits, and rejects failed fetch results', async () => {
  const api = createTinfoilWebApi(
    async () => '',
    async (name) => ({
      structuredContent:
        name === 'search'
          ? {
              results: [
                { title: 'bad', url: 'javascript:alert(1)', content: 'bad' },
                { title: 'private', url: 'https://localhost/private', content: 'bad' },
                { title: 'Evidence', url: 'https://example.com', content: 'A fact' },
              ],
            }
          : { results: [{ url: 'https://example.com', status: 'failed' }] },
    }),
  )
  expect(await api.search({ query: 'test', max_results: 3 }, createMockHttpClient())).toMatchObject([
    { title: 'Evidence', pageUrl: 'https://example.com' },
  ])
  await expect(api.fetchContent({ url: 'https://example.com' }, createMockHttpClient())).rejects.toThrow(
    'could not retrieve',
  )
})

it.each(['http://localhost/favicon', 'http://192.168.1.1/icon', 'data:image/png;base64,abc', 'javascript:alert(1)'])(
  'discards unsafe favicon %s without losing Tinfoil search evidence',
  async (favicon) => {
    const api = createTinfoilWebApi(
      async () => 'key',
      async () => ({
        structuredContent: { results: [{ title: 'Evidence', url: 'https://example.com', content: 'Fact', favicon }] },
      }),
    )
    expect(await api.search({ query: 'test', max_results: 1 }, createMockHttpClient())).toMatchObject([
      { title: 'Evidence', faviconUrl: null },
    ])
  },
)

it.each(['pages', 'results'] as const)('does not cite empty Tinfoil %s as page content', async (field) => {
  const api = createTinfoilWebApi(
    async () => 'key',
    async () => ({
      structuredContent: { [field]: [{ url: 'https://example.com/', status: 'completed', content: ' \n ' }] },
    }),
  )
  const sources: SourceMetadata[] = []
  const tools = createConfigs(createMockHttpClient(), sources, api)
  await expect(tools[1].execute({ url: 'https://example.com/' })).rejects.toThrow('could not retrieve')
  expect(sources).toEqual([])
})
