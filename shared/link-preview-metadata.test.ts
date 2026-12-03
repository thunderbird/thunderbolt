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

  it('reads content-first, single-quoted, unquoted, and mixed-case tags', () => {
    const metadata = extractLinkPreviewMetadata(
      page(`
        <META CONTENT="It's here" PROPERTY="OG:TITLE">
        <meta content='Single' property='og:description'>
        <meta property=og:site_name content=Unquoted>
      `),
      'https://preview.test/article',
    )
    expect(metadata.title).toBe("It's here")
    expect(metadata.summary).toBe('Single')
    expect(metadata.siteName).toBe('Unquoted')
  })

  it('keeps a > inside a quoted value', () => {
    const metadata = extractLinkPreviewMetadata(
      page(`
        <meta property="og:title" content="Q&amp;A > Tips">
        <meta property='og:description' content = 'a > b' >
        <meta property="og:site_name" content="Site">
      `),
      'https://preview.test/article',
    )
    expect(metadata.title).toBe('Q&A > Tips')
    expect(metadata.summary).toBe('a > b')
    expect(metadata.siteName).toBe('Site')
  })

  it('treats a stray apostrophe outside a value as text', () => {
    const metadata = extractLinkPreviewMetadata(
      page(`<meta property="og:title" content=It's><meta property="og:site_name" content="Site">`),
      'https://preview.test/article',
    )
    expect(metadata.title).toBe('It')
    expect(metadata.siteName).toBe('Site')
  })

  it('falls back to the next > when a quoted value never closes', () => {
    const metadata = extractLinkPreviewMetadata(
      page(`<meta name="x" content="unclosed><meta property=og:title content=Late>`),
      'https://preview.test/article',
    )
    expect(metadata.title).toBe('Late')
  })

  it.each([
    ['a long unclosed meta tag', `<meta ${'property="og:title" '.repeat(100_000)}`],
    ['many unclosed meta tags', '<meta property="og:title" content="x" '.repeat(50_000)],
    ['an attribute name with no value', `<meta ${'a'.repeat(1_000_000)}>`],
    ['many unclosed title tags', '<title'.repeat(300_000)],
    ['many unclosed quoted values', '<meta content="'.repeat(100_000)],
    ['many quoted values with spaces', `<meta ${'a=   "x" '.repeat(100_000)}`],
  ])('parses %s in linear time', (_label, hostile) => {
    const started = performance.now()
    const metadata = extractLinkPreviewMetadata(
      page(`${hostile}<meta property="og:title" content="Late">`),
      'https://preview.test/',
    )
    expect(performance.now() - started).toBeLessThan(500)
    expect(metadata.title).toBeTypeOf('string')
  })
})
