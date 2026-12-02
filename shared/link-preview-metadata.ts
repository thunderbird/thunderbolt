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

const metaRegexCache = new Map<string, [RegExp, RegExp]>()
const getMetaRegex = (attr: 'property' | 'name', value: string): [RegExp, RegExp] => {
  const key = `${attr}:${value}`
  const cached = metaRegexCache.get(key)
  if (cached) {
    return cached
  }
  const pair: [RegExp, RegExp] = [
    new RegExp(`<meta[^>]*${attr}=["']${value}["'][^>]*content=["']([^"']+)["'][^>]*>`, 'i'),
    new RegExp(`<meta[^>]*content=["']([^"']+)["'][^>]*${attr}=["']${value}["'][^>]*>`, 'i'),
  ]
  metaRegexCache.set(key, pair)
  return pair
}

/** Match a meta tag in either content-first or property-first form. */
const matchMeta = (html: string, attr: 'property' | 'name', value: string): string | null => {
  const [propertyFirst, contentFirst] = getMetaRegex(attr, value)
  return html.match(propertyFirst)?.[1] ?? html.match(contentFirst)?.[1] ?? null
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
  const ogTitle = matchMeta(html, 'property', 'og:title')
  const ogDesc = matchMeta(html, 'property', 'og:description')
  const ogImage = matchMeta(html, 'property', 'og:image')
  const ogSite = matchMeta(html, 'property', 'og:site_name')
  const hasSocial = ogTitle || ogDesc || ogImage || ogSite

  const fallbackTitle = hasSocial ? (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ?? null) : null
  const metaDesc = hasSocial ? matchMeta(html, 'name', 'description') : null

  const decode = (value: string | null) => (value?.trim() ? decodeHtmlEntities(value.trim()) : null)
  const previewImageUrl = ogImage ? ensureHttps(resolveUrl(baseUrl, ogImage)) : null
  return {
    previewImageUrl,
    summary: decode(ogDesc) ?? decode(metaDesc),
    title: decode(ogTitle) ?? decode(fallbackTitle),
    siteName: decode(ogSite),
  }
}
