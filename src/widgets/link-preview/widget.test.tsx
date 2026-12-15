/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { getClock } from '@/testing-library'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { ExternalLinkDialogProvider } from '@/components/chat/markdown-utils'
import { ContentViewProvider } from '@/content-view/context'
import type { SourceMetadata } from '@/types/source'
import { act, cleanup, render, fireEvent } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useSearchProviderStore } from '@/stores/search-provider-store'
import { clearAuthToken, getAuthToken, setAuthToken } from '@/lib/auth-token'
import * as platform from '@/lib/platform'
import { createClient, type HttpClient } from '@/lib/http'
import type { FetchFn } from '@/lib/proxy-fetch'
import { createRecordingClient } from '@/test-utils/http-client'
import { HttpClientProvider } from '@/contexts/http-client-context'
import { getDb } from '@/db/database'
import { eq } from 'drizzle-orm'
import { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import {
  saveProviderConnection,
  disconnectProviderConnection,
  updateProviderConnection,
} from '@/dal/provider-connections'
import { updateSettings } from '@/dal/settings'
import * as dal from '@/dal'
import * as proUtils from '@/integrations/thunderbolt-pro/utils'
import { clearCachedSession } from '@/lib/session-cache'
import { linkPreviewDatabaseName } from '@/lib/local-data-owner'
import { createTestProvider } from '@/test-utils/test-provider'
import { finalUrlHeader } from '@shared/proxy-protocol'
import { mockIntersectionObserver } from '@/test-utils/mock-intersection-observer'
import { LinkPreviewWidget } from './widget'
import { LinkPreview } from './display'
import type { ReactElement } from 'react'

const originalLocalSettings = useLocalSettingsStore.getState()
const originalAuthToken = getAuthToken()
beforeEach(async () => {
  await resetTestDatabase()
  await getDb().insert(chatThreadsTable).values({ id: 'preview-thread' })
  await getDb().insert(chatMessagesTable).values({ id: 'msg-1', chatThreadId: 'preview-thread', role: 'assistant' })
  clearAuthToken()
  useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example/v1', localMode: false })
  setAuthToken('cloud-account-token')
  await updateSettings(getDb(), { integrations_pro_is_enabled: true })
  useSearchProviderStore.getState().clearSearchProvider()
  imageFetches.length = 0
  pageFetches.length = 0
  imageResponse = okImage
  pageHtml = defaultPageHtml
  // Let a previous test's preview-cache write finish before clearing the store, or it lands afterwards.
  for (let tick = 0; tick < 10; tick++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  await platform.deleteIndexedDbDatabase(linkPreviewDatabaseName())
})
afterEach(() => {
  cleanup()
  useLocalSettingsStore.setState(originalLocalSettings)
  useSearchProviderStore.getState().clearSearchProvider()
  if (originalAuthToken) {
    setAuthToken(originalAuthToken)
  } else {
    clearAuthToken()
  }
})

const originalCreateImageBitmap = globalThis.createImageBitmap
let restoreIntersectionObserver = () => {}
beforeAll(async () => {
  await setupTestDatabase()
  // happy-dom's observer never fires; cards load their thumbnail only once on screen.
  restoreIntersectionObserver = mockIntersectionObserver(true)
  // happy-dom cannot decode images. The test PNG is 1×1, so the thumbnail step keeps it unchanged.
  globalThis.createImageBitmap = (async () => ({
    width: 1,
    height: 1,
    close: () => {},
  })) as unknown as typeof createImageBitmap
})

afterAll(async () => {
  restoreIntersectionObserver()
  globalThis.createImageBitmap = originalCreateImageBitmap
  await teardownTestDatabase()
})

const imageFetches: string[] = []
const pageFetches: string[] = []
const okImage = () => new Response(previewPng, { headers: { 'content-type': 'image/png' } })
/** What the universal fetch answers for an image. Tests override it; `beforeEach` restores the PNG. */
let imageResponse: () => Response = okImage

const defaultPageHtml = '<!doctype html><meta property="og:title" content="Server preview" />'
/** The HTML the universal fetch answers for a page. Tests override it; `beforeEach` restores the default. */
let pageHtml = defaultPageHtml

/** Records universal-fetch calls. Page loads return HTML; image loads return a PNG. */
const imageProxyFetch: FetchFn = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString()
    const accept = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('accept')
    if (accept?.includes('text/html')) {
      pageFetches.push(url)
      return new Response(pageHtml, { headers: { 'content-type': 'text/html' } })
    }
    imageFetches.push(url)
    return imageResponse()
  },
  { preconnect: async () => false },
)

const renderWithProviders = (ui: ReactElement, httpClient: HttpClient = createPreviewClient().client) => {
  const TestProvider = createTestProvider({ proxyFetch: imageProxyFetch })
  return render(ui, {
    wrapper: ({ children }) => (
      <TestProvider>
        <HttpClientProvider httpClient={httpClient}>
          <ContentViewProvider>
            <ExternalLinkDialogProvider>{children}</ExternalLinkDialogProvider>
          </ContentViewProvider>
        </HttpClientProvider>
      </TestProvider>
    ),
  })
}

const makeSource = (overrides: Partial<SourceMetadata> = {}): SourceMetadata => ({
  index: 1,
  url: 'https://example.com/article',
  title: 'Example Article',
  description: 'A great article about testing',
  image: 'https://example.com/img.png',
  favicon: 'https://example.com/favicon.ico',
  siteName: 'example.com',
  toolName: 'search',
  ...overrides,
})

/** Detects the loading skeleton rendered by the fallback (FetchLinkPreview) path */
const hasSkeleton = (container: HTMLElement) => container.querySelector('[data-slot="skeleton"]') !== null

const previewResponse = JSON.stringify({
  title: 'Server preview',
  summary: null,
  siteName: null,
  previewImageUrl: null,
})

// Smallest valid PNG. The card shows it from a blob URL after the proxy responds.
const previewPng = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49,
  0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

/** Records backend calls. Image bytes go through the universal proxy, not this client. */
const createPreviewClient = () => {
  const requests: { path: string; body: string }[] = []
  const client = createClient({
    prefixUrl: 'http://backend.test',
    fetch: async (input) => {
      const request = input instanceof Request ? input : new Request(input)
      const path = new URL(request.url).pathname.replace(/^\//, '')
      requests.push({ path, body: await request.clone().text() })
      return new Response(previewResponse, { headers: { 'content-type': 'application/json' } })
    },
  })
  return { client, requests }
}
/** Fake timers drive the queries; fake-indexeddb (the thumbnail cache) settles on real `setImmediate` ticks. */
const settleQueries = async () =>
  act(async () => {
    for (let pass = 0; pass < 10; pass++) {
      await getClock().runAllAsync()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })

describe('LinkPreviewWidget', () => {
  describe('instant render path (source + sources available)', () => {
    it('renders instantly when source index matches a source entry', () => {
      const sources = [makeSource({ index: 1 }), makeSource({ index: 2, title: 'Second Source' })]

      const { getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com/article" source="1" sourceMetadata={sources} messageId="msg-1" />,
      )

      expect(getByText('Example Article')).toBeTruthy()
      expect(getByText('A great article about testing')).toBeTruthy()
    })

    it('looks the source up by its index, not its array position', () => {
      // A follow-up turn's pool: numbering continued from an earlier turn, so position ≠ index.
      const sources = [makeSource({ index: 4, title: 'Fourth' }), makeSource({ index: 5, title: 'Fifth' })]

      const { getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com" source="5" sourceMetadata={sources} messageId="msg-1" />,
      )

      expect(getByText('Fifth')).toBeTruthy()
    })

    it.each([
      ['a selected connection', () => useSearchProviderStore.getState().selectSearchConnection('own-connection')],
      ['search off', () => useSearchProviderStore.getState().selectSearchProvider('none')],
      ['Cloud integrations off', () => updateSettings(getDb(), { integrations_pro_is_enabled: false })],
    ])('loads the thumbnail through the proxy when %s', async (_label, arrange) => {
      await arrange()
      const { client, requests } = createPreviewClient()
      const { container } = renderWithProviders(
        <LinkPreviewWidget
          url="https://example.com/article"
          source="1"
          sourceMetadata={[makeSource({ image: 'https://example.com/photo.jpg' })]}
          messageId="msg-1"
        />,
        client,
      )
      await settleQueries()

      expect(requests).toEqual([])
      expect(imageFetches).toEqual(['https://example.com/photo.jpg'])
      expect(container.querySelector('img')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
    })

    it('shows a cached thumbnail after a reload without fetching it again', async () => {
      const sources = [makeSource({ image: 'https://example.com/photo.jpg' })]
      const card = <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />

      renderWithProviders(card)
      await settleQueries()
      expect(imageFetches).toEqual(['https://example.com/photo.jpg'])
      cleanup()

      // A fresh provider has an empty query cache, as after a reload.
      const { container } = renderWithProviders(card)
      await settleQueries()

      expect(imageFetches).toEqual(['https://example.com/photo.jpg'])
      expect(container.querySelector('img')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
    })

    it('shows the publisher image without a request when signed out', async () => {
      clearAuthToken()
      clearCachedSession()
      const { client, requests } = createPreviewClient()
      const { container } = renderWithProviders(
        <LinkPreviewWidget
          url="https://example.com/article"
          source="1"
          sourceMetadata={[makeSource({ image: 'https://example.com/photo.jpg' })]}
          messageId="msg-1"
        />,
        client,
      )
      await settleQueries()

      expect(requests).toEqual([])
      expect(imageFetches).toEqual([])
      expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.com/photo.jpg')
    })

    it.each([
      [
        'integrations are off',
        async () => {
          await updateSettings(getDb(), { integrations_pro_is_enabled: false })
          return [spyOn(proUtils, 'hasProAccess').mockRejectedValue(new Error('pro unavailable'))]
        },
      ],
      [
        'Pro access is off',
        async () => [
          spyOn(proUtils, 'hasProAccess').mockResolvedValue(false),
          spyOn(dal, 'getSettingsRecords').mockRejectedValue(new Error('settings unavailable')),
        ],
      ],
    ] as const)('loads the thumbnail when %s even if the other check fails', async (_label, arrange) => {
      const stubs = await arrange()
      const error = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { client, requests } = createPreviewClient()
        const { container } = renderWithProviders(
          <LinkPreviewWidget
            url="https://example.com/article"
            source="1"
            sourceMetadata={[makeSource({ image: 'https://example.com/photo.jpg' })]}
            messageId="msg-1"
          />,
          client,
        )
        await settleQueries()
        expect(requests).toEqual([])
        expect(imageFetches).toEqual(['https://example.com/photo.jpg'])
        expect(container.querySelector('img')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
        expect(error).not.toHaveBeenCalled()
      } finally {
        error.mockRestore()
        for (const stub of stubs) {
          stub.mockRestore()
        }
      }
    })

    it('loads the preview image through the universal proxy and shows the bytes', async () => {
      const { client, requests } = createPreviewClient()
      const sources = [makeSource({ image: 'https://example.com/photo.jpg' })]

      const { container } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />,
        client,
      )
      expect(container.querySelector('img')).toBeNull()
      expect(requests).toEqual([])
      await settleQueries()

      expect(requests).toEqual([])
      expect(imageFetches).toEqual(['https://example.com/photo.jpg'])
      expect(container.querySelector('img')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
    })

    it('does not load the thumbnail until the card is on screen', async () => {
      const restore = mockIntersectionObserver(false)
      try {
        const sources = [makeSource({ image: 'https://example.com/photo.jpg' })]
        const { container } = renderWithProviders(
          <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />,
        )
        await settleQueries()

        expect(imageFetches).toEqual([])
        expect(container.querySelector('img')).toBeNull()
      } finally {
        restore()
      }
    })

    it('does not ask again after reload for an image the publisher refused', async () => {
      imageResponse = () =>
        new Response('missing', { status: 404, headers: { [finalUrlHeader]: 'https://example.com/photo.jpg' } })
      const sources = [makeSource({ image: 'https://example.com/photo.jpg' })]
      const card = <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />

      renderWithProviders(card)
      await settleQueries()
      cleanup()
      const { container } = renderWithProviders(card)
      await settleQueries()

      expect(imageFetches).toEqual(['https://example.com/photo.jpg'])
      expect(container.querySelector('img')).toBeNull()
    })

    it('asks again after reload when our backend rate-limited the image', async () => {
      imageResponse = () => new Response('Too many requests', { status: 429 })
      const sources = [makeSource({ image: 'https://example.com/photo.jpg' })]
      const card = <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />

      renderWithProviders(card)
      await settleQueries()
      cleanup()
      imageResponse = okImage
      const { container } = renderWithProviders(card)
      await settleQueries()

      expect(imageFetches).toEqual(['https://example.com/photo.jpg', 'https://example.com/photo.jpg'])
      expect(container.querySelector('img')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
    })

    it('renders private source metadata without loading the remote preview image', () => {
      const sources = [makeSource({ allowRemoteImages: false })]
      const { container, getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />,
      )
      expect(getByText('Example Article')).toBeInTheDocument()
      expect(getByText('A great article about testing')).toBeInTheDocument()
      expect(container.querySelector('img')).toBeNull()
      expect(container.querySelector('a')).toHaveAttribute('href', sources[0].url)
    })

    it.each([undefined, '99'])(
      'uses recorded private metadata without a valid source reference (%s)',
      async (source) => {
        useSearchProviderStore.getState().selectSearchProvider('cloud')
        const { client, requests } = createRecordingClient(() => previewResponse)
        const { container, getByText } = renderWithProviders(
          <LinkPreviewWidget
            url="https://example.com/article#section"
            source={source}
            sourceMetadata={[makeSource({ allowRemoteImages: false })]}
            messageId="msg-1"
          />,
          client,
        )
        await settleQueries()
        expect(getByText('Example Article')).toBeInTheDocument()
        expect(container.querySelector('img')).toBeNull()
        expect(requests).toEqual([])
      },
    )

    it('does not enrich an unrecognized URL from a private message after switching to cloud', async () => {
      useSearchProviderStore.getState().selectSearchProvider('cloud')
      const { client, requests } = createRecordingClient(() => previewResponse)
      const { container, getByText } = renderWithProviders(
        <LinkPreviewWidget
          url="https://different.example/private-query"
          sourceMetadata={[makeSource({ allowRemoteImages: false })]}
          messageId="msg-1"
        />,
        client,
      )
      await settleQueries()
      expect(getByText('different.example')).toBeInTheDocument()
      expect(container.querySelector('img')).toBeNull()
      expect(requests).toEqual([])
    })

    it.each(['http://localhost:8080/icon', 'http://192.168.1.1/icon', 'http://user:pass@example.com/icon'])(
      'does not load unsafe collected preview media %s',
      async (image) => {
        const { client, requests } = createPreviewClient()
        const { container } = renderWithProviders(
          <LinkPreviewWidget
            url="https://example.com/article"
            sourceMetadata={[makeSource({ image })]}
            messageId="msg-1"
          />,
          client,
        )
        await settleQueries()
        expect(container.querySelector('img')).toBeNull()
        expect(requests).toEqual([])
      },
    )

    it('renders without image when source has no image', () => {
      const sources = [makeSource({ image: null })]

      const { getByText, container } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />,
      )

      expect(getByText('Example Article')).toBeTruthy()
      expect(container.querySelector('img')).toBeNull()
    })

    it('renders empty description when source has no description', () => {
      const sources = [makeSource({ description: undefined })]

      const { getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />,
      )

      expect(getByText('Example Article')).toBeTruthy()
    })
  })

  describe('fallback path', () => {
    it.each([
      { name: 'source is missing', source: undefined, sources: undefined },
      { name: 'sources array is missing', source: '1', sources: undefined },
      { name: 'source index is out of bounds', source: '99', sources: [makeSource()] },
    ])('fetches the page through the universal fetch when $name', async ({ source, sources }) => {
      const { client, requests } = createRecordingClient(() => previewResponse)
      const { getByText } = renderWithProviders(
        <LinkPreviewWidget
          url="https://example.com"
          source={source}
          sourceMetadata={sources ? [...sources] : undefined}
          messageId="msg-1"
        />,
        client,
      )
      expect(requests).toEqual([])
      expect(pageFetches).toEqual([])
      await settleQueries()
      expect(requests).toEqual([])
      expect(pageFetches).toEqual(['https://example.com'])
      expect(getByText('Server preview')).toBeTruthy()
    })

    it('fetches through the universal fetch when Use Cloud Proxy is on, and through /v1/preview when it is off', async () => {
      const tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
      localStorage.setItem('proxy_enabled', 'true')
      try {
        const on = createPreviewClient()
        renderWithProviders(<LinkPreviewWidget url="https://example.com" messageId="msg-1" />, on.client)
        await settleQueries()
        expect(on.requests).toEqual([])
        expect(pageFetches).toEqual(['https://example.com'])
        cleanup()

        localStorage.setItem('proxy_enabled', 'false')
        const off = createPreviewClient()
        const { getByText } = renderWithProviders(
          <LinkPreviewWidget url="https://example.com/other" messageId="msg-1" />,
          off.client,
        )
        await settleQueries()
        expect(off.requests).toEqual([{ path: 'preview', body: JSON.stringify({ url: 'https://example.com/other' }) }])
        expect(pageFetches).toEqual(['https://example.com'])
        expect(getByText('Server preview')).toBeTruthy()
      } finally {
        localStorage.removeItem('proxy_enabled')
        tauri.mockRestore()
      }
    })

    it('loads the /v1/preview image through the session fetch when Use Cloud Proxy is off', async () => {
      const tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
      localStorage.setItem('proxy_enabled', 'false')
      try {
        const { client, requests } = createRecordingClient(() =>
          JSON.stringify({
            title: 'Server preview',
            summary: null,
            siteName: null,
            previewImageUrl: 'https://example.com/cover.png',
          }),
        )
        const { container } = renderWithProviders(
          <LinkPreviewWidget url="https://example.com/with-image" messageId="msg-1" />,
          client,
        )
        await settleQueries()
        expect(requests).toEqual(['preview'])
        expect(pageFetches).toEqual([])
        expect(imageFetches).toEqual(['https://example.com/cover.png'])
        expect(container.querySelector('img')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
      } finally {
        localStorage.removeItem('proxy_enabled')
        tauri.mockRestore()
      }
    })

    it('reuses page details for the same link in another message without fetching again', async () => {
      await getDb().insert(chatMessagesTable).values({ id: 'msg-2', chatThreadId: 'preview-thread', role: 'assistant' })

      renderWithProviders(<LinkPreviewWidget url="https://example.com/shared" messageId="msg-1" />)
      await settleQueries()
      cleanup()
      const { getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com/shared" messageId="msg-2" />,
      )
      await settleQueries()

      expect(pageFetches).toEqual(['https://example.com/shared'])
      expect(getByText('Server preview')).toBeTruthy()
    })

    it('fetches again for a message that saved an empty preview, and saves the real one', async () => {
      const emptyPreview = { title: null, summary: null, siteName: null, previewImageUrl: null }
      await getDb()
        .update(chatMessagesTable)
        .set({ cache: { 'linkPreview/https://example.com/old': emptyPreview } })
        .where(eq(chatMessagesTable.id, 'msg-1'))

      const { getByText } = renderWithProviders(<LinkPreviewWidget url="https://example.com/old" messageId="msg-1" />)
      await settleQueries()

      expect(pageFetches).toEqual(['https://example.com/old'])
      expect(getByText('Server preview')).toBeTruthy()
      const [message] = await getDb().select().from(chatMessagesTable).where(eq(chatMessagesTable.id, 'msg-1'))
      expect(message.cache?.['linkPreview/https://example.com/old']).toMatchObject({ title: 'Server preview' })
    })

    it('keeps a page with no metadata out of the message, without asking again after reload', async () => {
      pageHtml = '<!doctype html><p>No metadata here</p>'
      const card = <LinkPreviewWidget url="https://example.com/bare" messageId="msg-1" />

      renderWithProviders(card)
      await settleQueries()
      cleanup()
      const { getByText } = renderWithProviders(card)
      await settleQueries()

      expect(pageFetches).toEqual(['https://example.com/bare'])
      expect(getByText('example.com')).toBeTruthy()
      const [message] = await getDb().select().from(chatMessagesTable).where(eq(chatMessagesTable.id, 'msg-1'))
      expect(message.cache).toBeNull()
    })

    it('does not save an unavailable /v1/preview page in the message, and does not ask again after reload', async () => {
      const tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
      localStorage.setItem('proxy_enabled', 'false')
      try {
        const requests: string[] = []
        const client = createClient({
          prefixUrl: 'http://backend.test',
          fetch: async (input) => {
            requests.push(new URL(input instanceof Request ? input.url : input).pathname.slice(1))
            return Response.json({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' }, { status: 422 })
          },
        })
        const card = <LinkPreviewWidget url="https://example.com/down" messageId="msg-1" />

        renderWithProviders(card, client)
        await settleQueries()
        cleanup()
        const { getByText } = renderWithProviders(card, client)
        await settleQueries()

        expect(requests).toEqual(['preview'])
        expect(getByText('example.com')).toBeTruthy()
        const [message] = await getDb().select().from(chatMessagesTable).where(eq(chatMessagesTable.id, 'msg-1'))
        expect(message.cache).toBeNull()
      } finally {
        localStorage.removeItem('proxy_enabled')
        tauri.mockRestore()
      }
    })

    it.each([
      ['a search connection is selected', async () => useSearchProviderStore.getState().selectSearchConnection('own')],
      ['search is off', async () => useSearchProviderStore.getState().selectSearchProvider('none')],
      [
        'the user is signed out',
        async () => {
          clearAuthToken()
          clearCachedSession()
        },
      ],
      ['local mode is on', async () => useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })],
      ['Cloud integrations are off', () => updateSettings(getDb(), { integrations_pro_is_enabled: false })],
    ])('shows the hostname without a request when Use Cloud Proxy is off and %s', async (_label, arrange) => {
      const tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
      localStorage.setItem('proxy_enabled', 'false')
      try {
        await arrange()
        const { client, requests } = createPreviewClient()
        const { getByText } = renderWithProviders(
          <LinkPreviewWidget url="https://example.com/gated" messageId="msg-1" />,
          client,
        )
        await settleQueries()
        expect(requests).toEqual([])
        expect(pageFetches).toEqual([])
        expect(getByText('example.com')).toBeTruthy()
      } finally {
        localStorage.removeItem('proxy_enabled')
        tauri.mockRestore()
      }
    })

    it.each([
      ['Pro access is off', () => spyOn(proUtils, 'hasProAccess').mockResolvedValue(false), false],
      ['the Pro check errors', () => spyOn(proUtils, 'hasProAccess').mockRejectedValue(new Error('pro down')), true],
      [
        'the settings read errors',
        () => spyOn(dal, 'getSettingsRecords').mockRejectedValue(new Error('settings down')),
        true,
      ],
    ] as const)(
      'shows the hostname without a request when Use Cloud Proxy is off and %s',
      async (_label, stub, logsGateFailure) => {
        const tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
        localStorage.setItem('proxy_enabled', 'false')
        const check = stub()
        const error = spyOn(console, 'error').mockImplementation(() => {})
        try {
          const { client, requests } = createPreviewClient()
          const { getByText } = renderWithProviders(
            <LinkPreviewWidget url="https://example.com/gated" messageId="msg-1" />,
            client,
          )
          await settleQueries()
          expect(requests).toEqual([])
          expect(pageFetches).toEqual([])
          expect(getByText('example.com')).toBeTruthy()
          if (logsGateFailure) {
            expect(error).toHaveBeenCalledWith('Link preview gate failed', expect.any(Error))
          } else {
            expect(error).not.toHaveBeenCalled()
          }
        } finally {
          error.mockRestore()
          check.mockRestore()
          localStorage.removeItem('proxy_enabled')
          tauri.mockRestore()
        }
      },
    )

    it('does not fetch when Use Cloud Proxy is on and Cloud integrations are off', async () => {
      const tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
      localStorage.setItem('proxy_enabled', 'true')
      await updateSettings(getDb(), { integrations_pro_is_enabled: false })
      try {
        const { getByText } = renderWithProviders(<LinkPreviewWidget url="https://example.com" messageId="msg-1" />)
        await settleQueries()
        expect(pageFetches).toEqual([])
        expect(getByText('example.com')).toBeTruthy()
      } finally {
        localStorage.removeItem('proxy_enabled')
        tauri.mockRestore()
      }
    })

    it('uses known metadata even when the page has no title', async () => {
      const sources = [{ ...makeSource(), title: '' }]
      const { client, requests } = createRecordingClient(() => previewResponse)
      const { container, getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com" source="1" sourceMetadata={sources} messageId="msg-1" />,
        client,
      )
      expect(hasSkeleton(container)).toBe(false)
      expect(getByText('example.com')).toBeTruthy()
      expect(getByText('A great article about testing')).toBeTruthy()
      await settleQueries()
      expect(requests).toEqual([])
      expect(imageFetches).toEqual(['https://example.com/img.png'])
    })
  })
})

describe('standalone preview privacy', () => {
  beforeEach(() => {
    clearAuthToken()
    clearCachedSession()
  })
  it.each(['', 'https://waitlist.example/v1'])(
    'uses a hostname fallback without a request for local setup at %s',
    (cloudUrl) => {
      useLocalSettingsStore.setState({ cloudUrl, localMode: true })
      const { container, getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com/article" messageId="msg-1" />,
      )
      expect(hasSkeleton(container)).toBe(false)
      expect(getByText('example.com')).toBeTruthy()
    },
  )

  it('still renders collected source metadata locally', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })
    const { client, requests } = createPreviewClient()
    const { container, getByText } = renderWithProviders(
      <LinkPreviewWidget
        url="https://example.com/article"
        source="1"
        sourceMetadata={[makeSource()]}
        messageId="source-preview"
      />,
      client,
    )
    await settleQueries()
    expect(getByText('Example Article')).toBeTruthy()
    expect(getByText('A great article about testing')).toBeTruthy()
    expect(requests).toEqual([])
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.com/img.png')
  })

  it('preserves explicitly injected preview behavior in local mode', () => {
    useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })
    const { container } = renderWithProviders(
      <LinkPreviewWidget
        url="https://example.com/article"
        messageId="msg-1"
        fetchPreviewFn={async () => ({ title: 'Injected', summary: null, siteName: null, previewImageUrl: null })}
      />,
    )
    expect(hasSkeleton(container)).toBe(true)
  })
})

describe('cloud-account private-search preview routing', () => {
  it.each(['auto', 'cloud', 'none', 'connection'] as const)(
    'does not discover unrelated provider capabilities for passive previews (%s)',
    async (selection) => {
      await updateSettings(getDb(), { experimental_feature_otari: true })
      const id = await saveProviderConnection(getDb(), {
        provider: 'otari',
        name: 'Private Otari',
        url: 'https://otari.example/api/v1',
        authMethod: 'api_key',
        credentials: { apiKey: 'key' },
      })
      if (selection === 'connection') {
        useSearchProviderStore.getState().selectSearchConnection(id)
      } else {
        useSearchProviderStore.getState().selectSearchProvider(selection)
      }
      const discover = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [] }))
      try {
        const { client, requests } = createRecordingClient(() => previewResponse)
        renderWithProviders(<LinkPreviewWidget url="https://example.com/article" messageId="msg-1" />, client)
        await settleQueries()
        // The spy is process-global, so only count calls to the connection under test.
        const discoveryUrls = discover.mock.calls
          .map(([input]) => (input instanceof Request ? input.url : input.toString()))
          .filter((url) => url.startsWith('https://otari.example/'))
        expect(discoveryUrls).toEqual([])
        expect(requests).toEqual([])
        expect(pageFetches).toEqual(['https://example.com/article'])
      } finally {
        discover.mockRestore()
      }
    },
  )

  it.each(['auto', 'cloud'] as const)(
    'does not fetch previews with the Cloud connection disabled (%s)',
    async (selection) => {
      await updateSettings(getDb(), { integrations_pro_is_enabled: false })
      useSearchProviderStore.getState().selectSearchProvider(selection)
      const { client, requests } = createRecordingClient(() => previewResponse)
      const { getByText } = renderWithProviders(
        <LinkPreviewWidget url="https://example.com/article" messageId="msg-1" />,
        client,
      )
      await settleQueries()
      expect(requests).toEqual([])
      expect(pageFetches).toEqual([])
      expect(getByText('example.com')).toBeTruthy()
    },
  )

  it.each([true, false])(
    'does not fetch previews without authentication regardless of localMode: %s',
    async (localMode) => {
      clearAuthToken()
      clearCachedSession()
      useLocalSettingsStore.setState({ localMode })
      const { client, requests } = createRecordingClient(() => previewResponse)
      renderWithProviders(<LinkPreviewWidget url="https://example.com/article" messageId="msg-1" />, client)
      await settleQueries()
      expect(requests).toEqual([])
      expect(pageFetches).toEqual([])
    },
  )

  beforeEach(() => {
    setAuthToken('cloud-account-token')
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example/v1', localMode: true })
  })

  it.each(['connection', 'none'] as const)('fetches preview metadata when %s is selected', async (selection) => {
    if (selection === 'connection') {
      useSearchProviderStore.getState().selectSearchConnection('missing-private-connection')
    } else {
      useSearchProviderStore.getState().selectSearchProvider('none')
    }
    const { client, requests } = createRecordingClient(() => previewResponse)
    renderWithProviders(<LinkPreviewWidget url="https://example.com/private-research" messageId="msg-1" />, client)
    await settleQueries()
    expect(requests).toEqual([])
    expect(pageFetches).toEqual(['https://example.com/private-research'])
  })
  it.each(['exa', 'tinfoil', 'otari'] as const)(
    'fetches preview metadata for a selected %s connection',
    async (provider) => {
      const id = await saveProviderConnection(getDb(), {
        provider,
        name: 'Private',
        url: provider === 'otari' ? 'https://otari.example/api/v1' : null,
        authMethod: 'api_key',
        credentials: { apiKey: 'key' },
      })
      useSearchProviderStore.getState().selectSearchConnection(id)
      const { client, requests } = createRecordingClient(() => previewResponse)
      renderWithProviders(<LinkPreviewWidget url="https://example.com/private-research" messageId="msg-1" />, client)
      await settleQueries()
      expect(requests).toEqual([])
      expect(pageFetches).toEqual(['https://example.com/private-research'])
    },
  )
  it.each(['disabled', 'disconnected'] as const)(
    'fetches preview metadata after a selected connection is %s',
    async (change) => {
      const id = await saveProviderConnection(getDb(), {
        provider: 'tinfoil',
        name: 'Private',
        authMethod: 'api_key',
        credentials: { apiKey: 'key' },
      })
      useSearchProviderStore.getState().selectSearchConnection(id)
      if (change === 'disabled') {
        await updateProviderConnection(getDb(), id, { enabled: false })
      } else {
        await disconnectProviderConnection(getDb(), id)
      }
      const { client, requests } = createRecordingClient(() => previewResponse)
      renderWithProviders(<LinkPreviewWidget url="https://example.com/private-research" messageId="msg-1" />, client)
      await settleQueries()
      expect(requests).toEqual([])
      expect(pageFetches).toEqual(['https://example.com/private-research'])
    },
  )
  it('allows an explicit Cloud choice despite an unused private connection', async () => {
    await saveProviderConnection(getDb(), {
      provider: 'tinfoil',
      name: 'Private',
      authMethod: 'api_key',
      credentials: { apiKey: 'key' },
    })
    useSearchProviderStore.getState().selectSearchProvider('cloud')
    const { client, requests } = createRecordingClient(() => previewResponse)
    renderWithProviders(<LinkPreviewWidget url="https://example.com/article" messageId="msg-1" />, client)
    await settleQueries()
    expect(requests).toEqual([])
    expect(pageFetches).toEqual(['https://example.com/article'])
  })
})

describe('link preview image lifecycle', () => {
  it('loads a replacement image after the previous image failed', () => {
    const props = { title: 'Article', description: null, url: 'https://example.com' }
    const { container, rerender } = renderWithProviders(<LinkPreview {...props} image="https://example.com/old.png" />)
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('img')).toBeNull()
    rerender(<LinkPreview {...props} image="https://example.com/new.png" />)
    const image = container.querySelector('img')!
    expect(image.src).toBe('https://example.com/new.png')
    expect(image.className).toContain('opacity-0')
    fireEvent.load(image)
    expect(image.className).toContain('opacity-100')
  })

  it('starts loading when an image arrives after a preview without one', () => {
    const props = { title: 'Article', description: null, url: 'https://example.com' }
    const { container, rerender } = renderWithProviders(<LinkPreview {...props} image={null} />)
    rerender(<LinkPreview {...props} image="https://example.com/new.png" />)
    expect(container.querySelector('img')!.className).toContain('opacity-0')
  })
})

describe('link preview navigation', () => {
  it.each([
    ['https://example.com', true],
    ['javascript:alert(1)', false],
  ])('handles %s through the safe link boundary', (url, safe) => {
    const previous = useLocalSettingsStore.getState().externalLinkBehavior
    useLocalSettingsStore.setState({ externalLinkBehavior: 'ask' })
    try {
      const { getByRole, queryByRole } = renderWithProviders(
        <LinkPreview title="Article" description={null} image={null} url={url} />,
      )
      const link = getByRole('link')
      expect(link.getAttribute('href')).toBe(safe ? url : '#')
      expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      expect(fireEvent.click(link)).toBe(false)
      expect(queryByRole('alertdialog') !== null).toBe(safe)
    } finally {
      useLocalSettingsStore.setState({ externalLinkBehavior: previous })
    }
  })
})
