/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { extractLinkPreviewMetadata } from './link-preview-metadata'

const page = (head: string) => `<!doctype html><html><head>${head}</head><body></body></html>`

describe('extractLinkPreviewMetadata', () => {
  it('reads Open Graph fields and upgrades an image to HTTPS', () => {
    const metadata = extractLinkPreviewMetadata(
      page(`
        <meta property="og:title" content="Hello &amp; world" />
        <meta property="og:description" content="A &quot;short&quot; summary" />
        <meta property="og:image" content="http://preview.test/cover.png" />
        <meta property="og:site_name" content="Preview Test" />
      `),
      'https://preview.test/article',
    )
    expect(metadata).toEqual({
      title: 'Hello & world',
      summary: 'A "short" summary',
      siteName: 'Preview Test',
      previewImageUrl: 'https://preview.test/cover.png',
    })
  })

  it('resolves a relative image against the final page URL', () => {
    const metadata = extractLinkPreviewMetadata(
      page('<meta property="og:image" content="/cover.png" /><title>Article</title>'),
      'https://preview.test/news/story',
    )
    expect(metadata.previewImageUrl).toBe('https://preview.test/cover.png')
    expect(metadata.title).toBe('Article')
  })

  it('returns empty fields when the page has no Open Graph tags', () => {
    expect(extractLinkPreviewMetadata(page('<title>plain</title>'), 'https://preview.test/empty')).toEqual({
      previewImageUrl: null,
      summary: null,
      title: null,
      siteName: null,
    })
  })
})
