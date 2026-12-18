/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { APIError } from 'better-auth'

/*
 * Org resource URLs are stored as their validated parse (`URL.href`), so a path such as `/mcp/` keeps
 * its trailing slash and needs no redirect, and the stored, shown and dialled host are the same.
 * Trailing slashes are dropped only to compare.
 *
 * This is not an SSRF gate. It checks the form of an admin-entered URL, not where its host resolves
 * (private, loopback and metadata addresses pass). Containment belongs to the IP-pinning dialer the
 * consumer connects through.
 */

/** The longest URL accepted. */
export const orgUrlMaxLength = 2048

/** The secure schemes an org URL may use. `wss` is for agents, and only when the caller asks for it. */
export type OrgUrlScheme = 'https' | 'wss'

export type OrgUrlOptions = {
  schemes?: readonly OrgUrlScheme[]
  /**
   * Also accept plain `http`, for a model server on the organization's own network. Where it may be dialled is
   * the dialer's call (it refuses a public host over plain http), not this form check's.
   */
  allowPlainHttp?: boolean
}

/** Each secure scheme's plain counterpart, allowed only to loopback in development and tests. */
const plainScheme: Record<OrgUrlScheme, string> = { https: 'http:', wss: 'ws:' }

const isLoopbackHost = (hostname: string) =>
  hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)

const allowsLoopback = () => process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'

const isLocalPlainUrl = (url: URL) =>
  (url.protocol === 'http:' || url.protocol === 'ws:') && isLoopbackHost(url.hostname) && allowsLoopback()

/** Whether `url` is a plain-http or plain-ws loopback URL, which only development and tests may use. */
export const isLocalDevelopmentUrl = (url: string): boolean => isLocalPlainUrl(new URL(url))

// The message never quotes the URL: it can carry credentials.
const invalidUrl = (message: string) => new APIError('BAD_REQUEST', { message, code: 'ORG_URL_INVALID' })

/** The parsed URL, or a 400 `ORG_URL_INVALID` for anything an org resource may not point at. */
const parseOrgUrl = (raw: string, { schemes = ['https'], allowPlainHttp = false }: OrgUrlOptions) => {
  const trimmed = raw.trim()
  if (trimmed.length > orgUrlMaxLength) {
    throw invalidUrl('The URL is too long')
  }
  if (!URL.canParse(trimmed)) {
    throw invalidUrl('Not a URL')
  }
  const url = new URL(trimmed)
  // A bare `?` or `#` parses to an empty search or hash, so the raw text is checked too.
  if (url.username || url.password || trimmed.includes('?') || trimmed.includes('#')) {
    throw invalidUrl('The URL may not carry credentials, a query or a fragment')
  }
  const isSecure = schemes.some((scheme) => url.protocol === `${scheme}:`)
  const isLocalPlain = schemes.some((scheme) => url.protocol === plainScheme[scheme]) && isLocalPlainUrl(url)
  const isAllowedPlainHttp = allowPlainHttp && url.protocol === 'http:'
  if (!isSecure && !isLocalPlain && !isAllowedPlainHttp) {
    throw invalidUrl(`The URL must use ${allowPlainHttp ? [...schemes, 'http'].join(' or ') : schemes.join(' or ')}`)
  }
  return url
}

/**
 * The URL to store for an org resource: its parse (lowercase host, default port dropped, path as
 * entered), once it passes the rules. Accepts only `schemes` (https by default), plus their plain
 * counterpart to loopback in development and tests. Refuses credentials, a query or a fragment.
 * Throws a 400 `ORG_URL_INVALID`.
 */
export const validateOrgUrl = (raw: string, options: OrgUrlOptions = {}) => parseOrgUrl(raw, options).href

/** The comparison key of an org URL: its parse without trailing slashes. Never stored. */
const comparisonKey = (raw: string, options: OrgUrlOptions) => parseOrgUrl(raw, options).href.replace(/\/+$/, '')

/** Whether two URLs name the same endpoint. A URL that fails the rules matches nothing. */
export const isSameOrgUrl = (a: string, b: string) => {
  const options = { schemes: ['https', 'wss'], allowPlainHttp: true } as const
  try {
    return comparisonKey(a, options) === comparisonKey(b, options)
  } catch {
    return false
  }
}

/**
 * Whether `url` names the stored URL `storedUrl`: its exact parse first, which also matches a plain-http URL a
 * deployment connection was imported with (one `isSameOrgUrl` never matches), then `isSameOrgUrl`.
 */
export const isStoredOrgUrl = (url: string, storedUrl: string) =>
  (URL.canParse(url.trim()) && new URL(url.trim()).href === storedUrl) || isSameOrgUrl(url, storedUrl)
