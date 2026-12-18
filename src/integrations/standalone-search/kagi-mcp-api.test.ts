/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { createKagiMcpApi, reachesKagiThroughMcp } from './kagi-mcp-api'
import { searchProviders } from './providers'

beforeAll(() => {
  spyOn(console, 'error').mockImplementation(() => {})
})

const toolText = (text: string) => ({ content: [{ type: 'text', text }] })
const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] })

describe('Kagi MCP search', () => {
  it('calls kagi_search_fetch with a capped limit and keeps only public web results', async () => {
    const call = mock(async () =>
      toolText(
        JSON.stringify({
          search: [
            {
              title: 'Kagi & search',
              url: 'https://example.com/article',
              snippet: 'Some evidence',
              published: '2026-11-04',
            },
            { title: 'Private', url: 'http://localhost/private' },
            { url: 'https://example.com/untitled' },
          ],
          news: [{ title: 'News only', url: 'https://example.com/news' }],
        }),
      ),
    )
    const api = createKagiMcpApi(call)
    expect(await api.search({ query: 'example', max_results: 100 })).toEqual([
      {
        pageUrl: 'https://example.com/article',
        title: 'Kagi & search',
        snippet: 'Some evidence',
        faviconUrl: null,
        previewImageUrl: null,
        publishedDate: '2026-11-04',
      },
      {
        pageUrl: 'https://example.com/untitled',
        title: 'https://example.com/untitled',
        snippet: undefined,
        faviconUrl: null,
        previewImageUrl: null,
        publishedDate: null,
      },
    ])
    expect(call).toHaveBeenCalledWith('kagi_search_fetch', { query: 'example', limit: 20 })
  })

  it('treats an empty result object as no results', async () => {
    const api = createKagiMcpApi(async () => toolText('{}'))
    expect(await api.search({ query: 'nothing', max_results: 3 })).toEqual([])
  })

  it('rejects tool errors without passing Kagi detail on', async () => {
    const api = createKagiMcpApi(async () => toolError('Kagi Search API error (402): provider private detail'))
    const failure = api.search({ query: 'test', max_results: 1 })
    await expect(failure).rejects.toThrow('Search provider could not complete the request')
    await expect(failure).rejects.not.toThrow('provider private detail')
  })

  it.each([
    ['prose', 'Kagi says: provider private detail'],
    ['an unexpected shape', JSON.stringify({ search: 'provider private detail' })],
  ])('rejects %s with the generic message', async (_, text) => {
    const failure = createKagiMcpApi(async () => toolText(text)).search({ query: 'test', max_results: 1 })
    await expect(failure).rejects.toThrow('Search provider could not complete the request')
    await expect(failure).rejects.not.toThrow('provider private detail')
  })
})

describe('Kagi MCP page content', () => {
  it('extracts page markdown through kagi_extract and applies the length limit', async () => {
    const call = mock(async () => toolText('# Article\n\nBody'))
    const api = createKagiMcpApi(call)
    expect(await api.fetchContent({ url: 'https://example.com/article', max_length: 5 })).toEqual({
      url: 'https://example.com/article',
      title: null,
      text: '# Art',
      isTruncated: true,
      favicon: null,
      image: null,
      author: null,
    })
    expect(call).toHaveBeenCalledWith('kagi_extract', { url: 'https://example.com/article' })
  })

  it.each([
    ['a tool error', toolError('Kagi Extract API failed to extract page: provider private detail')],
    ['blank markdown', toolText(' \n ')],
  ])('rejects %s with the generic page message', async (_, result) => {
    const api = createKagiMcpApi(async () => result)
    await expect(api.fetchContent({ url: 'https://example.com/' })).rejects.toThrow(
      'The search provider could not retrieve this page.',
    )
  })

  it('refuses non-public pages before calling Kagi', async () => {
    const call = mock(async () => toolText('Body'))
    const api = createKagiMcpApi(call)
    await expect(api.fetchContent({ url: 'http://127.0.0.1/private' })).rejects.toThrow('Only public')
    expect(call).not.toHaveBeenCalled()
  })
})

describe('reachesKagiThroughMcp', () => {
  it.each([
    [true, true],
    [false, false],
  ])(
    'routes Kagi through MCP only when requests leave from the browser (from browser: %p)',
    (fromBrowser, expected) => {
      expect(reachesKagiThroughMcp('kagi', fromBrowser)).toBe(expected)
    },
  )

  it.each([...Object.keys(searchProviders).filter((provider) => provider !== 'kagi'), 'tinfoil'])(
    'never routes %s through the Kagi MCP server',
    (provider) => {
      expect(reachesKagiThroughMcp(provider, true)).toBe(false)
    },
  )
})
