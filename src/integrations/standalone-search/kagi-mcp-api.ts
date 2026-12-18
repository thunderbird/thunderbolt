/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'
import type { WebToolApi } from '@/integrations/thunderbolt-pro/tools'
import { sendsFromBrowser } from '@/lib/proxy-fetch'
import { createToolCaller, readMcpToolText, type CallTool } from './mcp-api'
import { isPublicWebUrl } from './url-policy'
import { clampContentLength, clampResultCount } from './limits'
import { nonPublicPageMessage, searchFailedMessage, unavailablePageMessage } from './messages'
import { plainText } from './plain-text'

const kagiMcpUrl = 'https://mcp.kagi.com/mcp'

// `kagi_search_fetch` returns its results as one JSON text block grouped by category (`{}` when there are none); only
// web results are used. Titles and snippets arrive without markup today, but are stripped like every provider's.
const kagiSearchResultsSchema = z.object({
  search: z
    .array(
      z.object({
        url: z.string(),
        title: z.string().nullish(),
        snippet: z.string().nullish(),
        published: z.string().nullish(),
      }),
    )
    .nullish(),
})

/** Parses the search block, failing with the generic message so a JSON parser error cannot quote provider text. */
const parseSearchResults = (text: string) => {
  try {
    return kagiSearchResultsSchema.parse(JSON.parse(text)).search ?? []
  } catch (error) {
    console.error('Unexpected Kagi MCP search output:', error)
    throw new Error(searchFailedMessage, { cause: error })
  }
}

/**
 * Kagi's REST API rejects browser origins, but its hosted MCP server allows them and accepts the same API key.
 * Search and page extraction that would leave from this browser tab therefore go through MCP; native and proxied
 * sessions stay on REST.
 */
export const reachesKagiThroughMcp = (provider: string, fromBrowser: boolean = sendsFromBrowser()): boolean =>
  provider === 'kagi' && fromBrowser

/** Calls Kagi's MCP tools with the API key; `signal` lets a caller such as key verification cancel the call. */
export const kagiToolCaller = (getApiKey: () => Promise<string>, signal?: AbortSignal): CallTool =>
  createToolCaller(new URL(kagiMcpUrl), getApiKey, signal)

/** Adapts Kagi's MCP tools to the same search and page-content contract as its REST endpoints. */
export const createKagiMcpApi = (callTool: CallTool) =>
  ({
    search: async ({ query, max_results }) => {
      const text = readMcpToolText(
        await callTool('kagi_search_fetch', { query, limit: clampResultCount(max_results) }),
        searchFailedMessage,
      )
      return parseSearchResults(text)
        .filter((result) => isPublicWebUrl(result.url))
        .map((result) => ({
          pageUrl: result.url,
          title: plainText(result.title ?? result.url),
          snippet: result.snippet ? plainText(result.snippet) : undefined,
          faviconUrl: null,
          previewImageUrl: null,
          publishedDate: result.published ?? null,
        }))
    },
    fetchContent: async ({ url, max_length }) => {
      if (!isPublicWebUrl(url)) {
        throw new Error(nonPublicPageMessage)
      }
      const limit = clampContentLength(max_length)
      const markdown = readMcpToolText(await callTool('kagi_extract', { url }), unavailablePageMessage)
      if (!markdown.trim()) {
        throw new Error(unavailablePageMessage)
      }
      return {
        url,
        title: null,
        text: markdown.slice(0, limit),
        isTruncated: markdown.length > limit,
        favicon: null,
        image: null,
        author: null,
      }
    },
  }) satisfies WebToolApi
