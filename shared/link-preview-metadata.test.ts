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

  /** Fastest of several parses, so a GC pause or a cold JIT in one run does not count. */
  const fastestParseMs = (html: string) => {
    const runs = Array.from({ length: 5 }, () => {
      const started = performance.now()
      extractLinkPreviewMetadata(html, 'https://preview.test/')
      return performance.now() - started
    })
    return Math.min(...runs)
  }

  // Each case builds a hostile body from `n` repeats, with no `>` after it: a later `>` would close the tag and
  // hide the backtracking. Quadrupling `n` costs about 4× when the parse is linear and about 16× when it is
  // quadratic, so the ratio tells them apart whatever the host's speed.
  it.each([
    ['a long unclosed meta tag', (n: number) => `<meta ${'property="og:title" '.repeat(n)}`],
    ['many unclosed meta tags', (n: number) => '<meta property="og:title" content="x" '.repeat(n / 2)],
    ['an attribute name with no value', (n: number) => `<meta ${'a'.repeat(n * 10)}>`],
    ['many unclosed title tags', (n: number) => `<meta property="og:title" content="t">${'<title'.repeat(n * 3)}`],
    ['many unclosed quoted values', (n: number) => '<meta content="'.repeat(n)],
    ['many quoted values with spaces', (n: number) => `<meta ${'a=   "x" '.repeat(n)}`],
  ])('parses %s in linear time', (_label, hostile) => {
    expect(fastestParseMs(hostile(100_000)) / Math.max(fastestParseMs(hostile(25_000)), 0.05)).toBeLessThan(10)
  })
})
