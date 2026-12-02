/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { finalUrlHeader } from '@shared/proxy-protocol'
import { loadPreviewMetadata } from './metadata'

const html = (head: string) => `<!doctype html><html><head>${head}</head></html>`

const ok = (body: string, status = 200, headers: Record<string, string> = { 'content-type': 'text/html' }) =>
  new Response(body, { status, headers })

describe('loadPreviewMetadata', () => {
  it('fetches the page with the app language and reads the metadata', async () => {
    const seen: { url: string; acceptLanguage: string | null }[] = []
    const metadata = await loadPreviewMetadata(
      'https://example.com/article',
      async (url, init) => {
        seen.push({ url, acceptLanguage: new Headers(init?.headers).get('accept-language') })
        return ok(html('<meta property="og:title" content="Article" />'))
      },
      'de,en;q=0.9',
    )
    expect(seen).toEqual([{ url: 'https://example.com/article', acceptLanguage: 'de,en;q=0.9' }])
    expect(metadata.title).toBe('Article')
  })

  it('resolves the image against the proxy final URL', async () => {
    const metadata = await loadPreviewMetadata(
      'https://example.com/start',
      async () =>
        ok(html('<meta property="og:image" content="/cover.png" />'), 200, {
          'content-type': 'text/html',
          [finalUrlHeader]: 'https://cdn.example/news/story',
        }),
      'en-US,en;q=0.9',
    )
    expect(metadata.previewImageUrl).toBe('https://cdn.example/cover.png')
  })

  it('follows a redirect only to another public page', async () => {
    const seen: string[] = []
    const metadata = await loadPreviewMetadata(
      'https://example.com/old',
      async (url) => {
        seen.push(url)
        if (url.endsWith('/old')) {
          return ok('', 302, { location: 'https://example.com/new' })
        }
        return ok(html('<meta property="og:title" content="Moved" />'))
      },
      'en-US,en;q=0.9',
    )
    expect(seen).toEqual(['https://example.com/old', 'https://example.com/new'])
    expect(metadata.title).toBe('Moved')
  })

  it('refuses a redirect onto a private address', async () => {
    const seen: string[] = []
    await expect(
      loadPreviewMetadata(
        'https://example.com/old',
        async (url) => {
          seen.push(url)
          return ok('', 302, { location: 'http://127.0.0.1/secret' })
        },
        'en-US,en;q=0.9',
      ),
    ).rejects.toThrow('Preview unavailable')
    expect(seen).toEqual(['https://example.com/old'])
  })

  it('refuses a private page before any request', async () => {
    const seen: string[] = []
    await expect(
      loadPreviewMetadata(
        'http://127.0.0.1/secret',
        async (url) => {
          seen.push(url)
          return ok('')
        },
        'en-US,en;q=0.9',
      ),
    ).rejects.toThrow('Preview unavailable')
    expect(seen).toEqual([])
  })

  it('resolves a relative image against the final response URL', async () => {
    const response = ok(html('<meta property="og:image" content="cover.png" />'))
    Object.defineProperty(response, 'url', { value: 'https://example.com/news/article' })
    const metadata = await loadPreviewMetadata('https://example.com/old', async () => response, 'en')
    expect(metadata.previewImageUrl).toBe('https://example.com/news/cover.png')
  })

  it('ignores a private response URL', async () => {
    const response = ok(html('<meta property="og:image" content="cover.png" />'))
    Object.defineProperty(response, 'url', { value: 'http://127.0.0.1/news/article' })
    const metadata = await loadPreviewMetadata('https://example.com/old', async () => response, 'en')
    expect(metadata.previewImageUrl).toBe('https://example.com/cover.png')
  })

  it('stops waiting when the host does not answer', async () => {
    await expect(
      loadPreviewMetadata(
        'https://example.com/article',
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'))
            })
          }),
        'en',
        30,
      ),
    ).rejects.toThrow()
  })

  it('stops reading a body that never finishes', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {})
      },
    })
    await expect(
      loadPreviewMetadata(
        'https://example.com/article',
        async () => new Response(stream, { headers: { 'content-type': 'text/html' } }),
        'en',
        30,
      ),
    ).rejects.toThrow()
  })

  it('drops an image address that is not a public web URL', async () => {
    const metadata = await loadPreviewMetadata(
      'https://example.com/article',
      async () => ok(html('<meta property="og:image" content="http://192.168.1.1/cover.png" />')),
      'en-US,en;q=0.9',
    )
    expect(metadata.previewImageUrl).toBeNull()
  })
})
