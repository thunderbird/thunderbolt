/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'
import type { HttpClient } from '@/lib/http'
import type { FetchContentData, FetchContentParams } from '@/integrations/thunderbolt-pro/schemas'
import { isPublicWebUrl, publicWebMediaUrl } from './url-policy'
import { clampContentLength } from './limits'
import { unavailablePageMessage } from './messages'
import type { SearchProvider } from './providers'

const pageUrl = z.string().refine(isPublicWebUrl)
const exaContents = z.object({
  results: z.array(
    z.object({
      url: pageUrl,
      text: z.string(),
      title: z.string().nullish(),
      author: z.string().nullish(),
      publishedDate: z.string().nullish(),
      image: z.string().nullish(),
      favicon: z.string().nullish(),
    }),
  ),
})
const tavilyContents = z.object({
  results: z.array(
    z.object({
      url: pageUrl,
      raw_content: z.string(),
      favicon: z.string().nullish(),
    }),
  ),
})

const kagiContents = z.object({
  data: z.array(z.object({ url: pageUrl, markdown: z.string().nullish() })),
})

// Allows the maximum requested text plus JSON escaping and metadata, without retaining arbitrary provider bodies.
const maxContentResponseBytes = 1024 * 1024

/** Enforces the response budget before JSON parsing, including chunked or decompressed bodies. */
const readContentResponse = async (response: Response, signal: AbortSignal): Promise<unknown> => {
  const tooLarge = () => new Error('The search provider returned too much content. Try another page.')
  if (Number(response.headers.get('content-length')) > maxContentResponseBytes) {
    void response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (!response.body) {
    throw new Error(unavailablePageMessage)
  }
  const reader = response.body.getReader()
  // Cancelling the reader also settles a pending read if a transport doesn't propagate the request signal to its body.
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let bytes = 0
  try {
    if (signal.aborted) {
      cancel()
      signal.throwIfAborted()
    }
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        return JSON.parse(chunks.join('') + decoder.decode())
      }
      bytes += value.byteLength
      if (bytes > maxContentResponseBytes) {
        void reader.cancel().catch(() => {})
        throw tooLarge()
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

type ProviderPage = Omit<NonNullable<FetchContentData>, 'isTruncated'>

type ContentAdapter = {
  url: string
  headers: (apiKey: string) => Record<string, string>
  body: (url: string, limit: number) => unknown
  parse: (data: unknown) => ProviderPage | undefined
}

/** Fixed endpoints and response shapes; the model only ever chooses the page URL sent in the body. */
const contentAdapters = {
  exa: {
    url: 'https://api.exa.ai/contents',
    headers: (apiKey) => ({ 'x-api-key': apiKey }),
    body: (url, limit) => ({ urls: [url], text: { maxCharacters: limit + 1 } }),
    parse: (data) => {
      const page = exaContents.parse(data).results[0]
      if (!page) {
        return undefined
      }
      return {
        url: page.url,
        title: page.title ?? null,
        text: page.text,
        image: publicWebMediaUrl(page.image),
        favicon: publicWebMediaUrl(page.favicon),
        author: page.author ?? null,
        publishedDate: page.publishedDate ?? null,
      }
    },
  },
  tavily: {
    url: 'https://api.tavily.com/extract',
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
    body: (url) => ({ urls: [url], extract_depth: 'basic', format: 'markdown', include_favicon: true }),
    parse: (data) => {
      const page = tavilyContents.parse(data).results[0]
      if (!page) {
        return undefined
      }
      return {
        url: page.url,
        title: null,
        text: page.raw_content,
        favicon: publicWebMediaUrl(page.favicon),
        image: null,
        author: null,
      }
    },
  },
  kagi: {
    url: 'https://kagi.com/api/v1/extract',
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
    body: (url) => ({ pages: [{ url }] }),
    parse: (data) => {
      const page = kagiContents.parse(data).data[0]
      // Kagi reports a per-page failure as `markdown: null` beside an `error`, which stays out of model context.
      if (!page?.markdown) {
        return undefined
      }
      return { url: page.url, title: null, text: page.markdown, favicon: null, image: null, author: null }
    },
  },
} satisfies Partial<Record<SearchProvider, ContentAdapter>>

type ContentProvider = keyof typeof contentAdapters

/** Whether a device-local search provider can also retrieve page text through a fixed adapter. */
export const supportsContent = (provider: string): provider is ContentProvider =>
  Object.hasOwn(contentAdapters, provider)

/** Retrieve bounded evidence through fixed provider endpoints, never from model-controlled device URLs. */
export const fetchProviderContent = async (
  provider: ContentProvider,
  apiKey: string,
  { url, max_length }: FetchContentParams,
  client: HttpClient,
  signal?: AbortSignal,
): Promise<FetchContentData> => {
  pageUrl.parse(url)
  const adapter: ContentAdapter = contentAdapters[provider]
  const limit = clampContentLength(max_length)
  const deadline = new AbortController()
  const timeout = setTimeout(() => deadline.abort(new DOMException('Request timed out', 'TimeoutError')), 30_000)
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  try {
    const response = await client.post(adapter.url, {
      headers: adapter.headers(apiKey),
      json: adapter.body(url, limit),
      credentials: 'omit',
      redirect: 'error',
      signal: requestSignal,
    })
    const page = adapter.parse(await readContentResponse(response, requestSignal))
    if (!page?.text.trim()) {
      throw new Error(unavailablePageMessage)
    }
    return { ...page, text: page.text.slice(0, limit), isTruncated: page.text.length > limit }
  } finally {
    clearTimeout(timeout)
    deadline.abort()
  }
}
