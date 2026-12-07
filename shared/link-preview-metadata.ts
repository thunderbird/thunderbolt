/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Title, summary, site name, and image address parsed from a page. The image bytes are separate. */
export type LinkPreviewMetadata = {
  previewImageUrl: string | null
  summary: string | null
  title: string | null
  siteName: string | null
}

/**
 * The `code` `POST /v1/preview` returns with a 502 when the page itself could not be read: the publisher
 * answered with a lasting error status, its address is blocked or its domain does not exist, its redirects
 * loop, or it sent an empty body or more than the size limit. The app remembers that for a while instead of
 * saving an empty preview for good. Our own deadline and brief failures answer without it.
 */
export const previewUnavailableCode = 'PREVIEW_UNAVAILABLE'

/**
 * Whether a publisher's error status is likely brief: a server error (a 503 during a deploy) or a 429 from a
 * publisher throttling us. Such a failure is retried on the next view rather than remembered.
 */
export const isBriefUpstreamStatus = (status: number): boolean => status >= 500 || status === 429

const decodeHtmlEntities = (text: string): string =>
  text
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

const resolveUrl = (baseUrl: string, relativeUrl: string): string => {
  try {
    return new URL(relativeUrl, baseUrl).href
  } catch {
    return relativeUrl
  }
}

/** Returns the URL upgraded to https://, or null if it isn't http(s). */
const ensureHttps = (raw: string | null | undefined): string | null => {
  if (!raw) {
    return null
  }
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:') {
      return url.toString()
    }
    if (url.protocol === 'http:') {
      url.protocol = 'https:'
      return url.toString()
    }
    return null
  } catch {
    return null
  }
}

/**
 * One attribute (name with an optional value) or one stray character per match.
 * The value is optional rather than required so a name that isn't followed by `=` is consumed whole
 * instead of being backtracked one character at a time.
 */
const attributeToken = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?|[\s\S]/g

/** Attributes of one tag, keyed by lowercased name. The first occurrence of a name wins, as in HTML. */
const parseAttributes = (tag: string): Map<string, string> => {
  const attributes = new Map<string, string>()
  for (const [, name, doubleQuoted, singleQuoted, unquoted] of tag.matchAll(attributeToken)) {
    const key = name?.toLowerCase()
    if (key && !attributes.has(key)) {
      attributes.set(key, doubleQuoted ?? singleQuoted ?? unquoted ?? '')
    }
  }
  return attributes
}

/** Index of the next case-insensitive `pattern` match at or after `from`, or -1. */
const indexOfPattern = (html: string, pattern: RegExp, from: number): number => {
  pattern.lastIndex = from
  return pattern.exec(html)?.index ?? -1
}

/**
 * Index of the `>` that closes the tag opened before `from`, or -1.
 * A quoted attribute value (a quote right after `=` and optional whitespace) is stepped over, so
 * `content="A > B"` keeps its `>`. A quote anywhere else is plain text, as in HTML, and an unclosed
 * value falls back to the next `>`. Each character is visited a bounded number of times.
 */
const indexOfTagEnd = (html: string, from: number): number => {
  let i = from
  while (i < html.length) {
    const char = html[i]
    if (char === '>') {
      return i
    }
    i++
    if (char !== '=') {
      continue
    }
    while (i < html.length && /\s/.test(html[i])) {
      i++
    }
    const quote = html[i]
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, i + 1)
      if (close === -1) {
        return html.indexOf('>', i)
      }
      i = close + 1
    }
  }
  return -1
}

/**
 * Attributes of every closed `<meta>` tag, in document order.
 * A forward scan rather than one tag regex: a tag pattern backtracks quadratically on a long
 * unclosed `<meta`, and this runs on the UI thread against publisher HTML.
 */
const readMetaTags = (html: string): Map<string, string>[] => {
  const tags: Map<string, string>[] = []
  let from = 0
  while (true) {
    const start = indexOfPattern(html, /<meta/gi, from)
    const end = start === -1 ? -1 : indexOfTagEnd(html, start)
    if (end === -1) {
      return tags
    }
    tags.push(parseAttributes(html.slice(start + '<meta'.length, end)))
    from = end + 1
  }
}

/** Content of the first meta tag whose `attr` equals `value` (case-insensitive) and has non-empty content. */
const matchMeta = (tags: Map<string, string>[], attr: 'property' | 'name', value: string): string | null =>
  tags
    .find((attributes) => attributes.get(attr)?.toLowerCase() === value && attributes.get('content'))
    ?.get('content') ?? null

/** Text of the first `<title>` element, found with the same forward scan as the meta tags. */
const readTitle = (html: string): string | null => {
  const start = indexOfPattern(html, /<title/gi, 0)
  const open = start === -1 ? -1 : html.indexOf('>', start)
  const close = open === -1 ? -1 : indexOfPattern(html, /<\/title>/gi, open)
  return close === -1 ? null : html.slice(open + 1, close)
}

/**
 * Read Open Graph title, description, image, and site name from HTML.
 * A page with no Open Graph tags yields empty fields. The title element and the
 * description meta tag are fallbacks only when some Open Graph tag is present.
 * Image addresses are resolved against `baseUrl` and upgraded to HTTPS.
 *
 * @param html - The page body, already size-capped by the caller.
 * @param baseUrl - The final page URL, used to resolve a relative image address.
 */
export const extractLinkPreviewMetadata = (html: string, baseUrl: string): LinkPreviewMetadata => {
  const tags = readMetaTags(html)
  const ogTitle = matchMeta(tags, 'property', 'og:title')
  const ogDesc = matchMeta(tags, 'property', 'og:description')
  const ogImage = matchMeta(tags, 'property', 'og:image')
  const ogSite = matchMeta(tags, 'property', 'og:site_name')
  const hasSocial = ogTitle || ogDesc || ogImage || ogSite

  const fallbackTitle = hasSocial ? readTitle(html) : null
  const metaDesc = hasSocial ? matchMeta(tags, 'name', 'description') : null

  const decode = (value: string | null) => (value?.trim() ? decodeHtmlEntities(value.trim()) : null)
  const previewImageUrl = ogImage ? ensureHttps(resolveUrl(baseUrl, ogImage)) : null
  return {
    previewImageUrl,
    summary: decode(ogDesc) ?? decode(metaDesc),
    title: decode(ogTitle) ?? decode(fallbackTitle),
    siteName: decode(ogSite),
  }
}
