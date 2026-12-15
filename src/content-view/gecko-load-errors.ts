/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isSafeUrl } from '@/lib/url-utils'
import type { PreviewLoadError } from './preview-tabs'

// nsresult values as xpcom/base/ErrorList.py builds them: severity, module + 0x45, code.
const moduleBaseOffset = 0x45

/**
 * The failure nsresult for `code` in Gecko error module `module`, as an unsigned 32-bit number:
 * the severity bit, then the module plus 0x45 in bits 16–28, then the code in the low 16 bits.
 */
const failure = (module: number, code: number) => (0x80000000 | ((module + moduleBaseOffset) << 16) | code) >>> 0

/** The Gecko error module of an nsresult, undoing the 0x45 offset `failure` adds. */
const moduleOf = (error: number) => ((error >>> 16) - moduleBaseOffset) & 0x1fff

const networkModule = 6
const securityModule = 21
const uriLoaderModule = 24

/** The nsresult for `code` in the network module (NS_ERROR_MODULE_NETWORK), e.g. `network(30)` is NS_ERROR_UNKNOWN_HOST. */
const network = (code: number) => failure(networkModule, code)

/** The nsresult for `code` in the URI loader module (NS_ERROR_MODULE_URILOADER), e.g. `uriLoader(30)` is NS_ERROR_MALWARE_URI. */
const uriLoader = (code: number) => failure(uriLoaderModule, code)

// nsINSSErrorsService's classes, for errors in the security module.
const sslProtocolClass = 1
const badCertClass = 2

const byError = new Map<number, PreviewLoadError>([
  [network(16), 'offline'], // NS_ERROR_OFFLINE
  [network(30), 'unknownHost'], // NS_ERROR_UNKNOWN_HOST
  [network(13), 'connection'], // NS_ERROR_CONNECTION_REFUSED
  [network(14), 'connection'], // NS_ERROR_NET_TIMEOUT
  [network(20), 'connection'], // NS_ERROR_NET_RESET
  [network(31), 'connection'], // NS_ERROR_REDIRECT_LOOP
  [network(42), 'connection'], // NS_ERROR_UNKNOWN_PROXY_HOST
  [network(51), 'connection'], // NS_ERROR_UNKNOWN_SOCKET_TYPE
  [network(71), 'connection'], // NS_ERROR_NET_INTERRUPT
  [network(72), 'connection'], // NS_ERROR_PROXY_CONNECTION_REFUSED
  [network(76), 'connection'], // NS_ERROR_NET_PARTIAL_TRANSFER
  [network(84), 'connection'], // NS_ERROR_NET_HTTP3_PROTOCOL_ERROR
  [network(89), 'certificate'], // NS_ERROR_BAD_HSTS_CERT
  [network(82), 'secureConnection'], // NS_ERROR_NET_INADEQUATE_SECURITY
  [network(19), 'blocked'], // NS_ERROR_PORT_ACCESS_NOT_ALLOWED
  [network(95), 'blocked'], // NS_ERROR_OS_LOCAL_NETWORK_ACCESS_DENIED
  [uriLoader(30), 'dangerous'], // NS_ERROR_MALWARE_URI
  [uriLoader(31), 'dangerous'], // NS_ERROR_PHISHING_URI
  [uriLoader(35), 'dangerous'], // NS_ERROR_UNWANTED_URI
  [uriLoader(38), 'dangerous'], // NS_ERROR_HARMFUL_URI
  [uriLoader(46), 'dangerous'], // NS_ERROR_HARMFULADDON_URI
])

/**
 * What a failed Gecko load means for the user, from Gecko's nsresult and, for TLS
 * failures, nsINSSErrorsService's error class. Unknown codes are `other`.
 */
export const toLoadError = (error: number, errorClass: number): PreviewLoadError => {
  const known = byError.get(error >>> 0)
  if (known) {
    return known
  }
  if (moduleOf(error) !== securityModule) {
    return 'other'
  }
  if (errorClass === badCertClass) {
    return 'certificate'
  }
  return errorClass === sslProtocolClass ? 'secureConnection' : 'other'
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/** A failed load as the helper reports it: what went wrong and, when it's a web page, the URL that failed. */
export type GeckoLoadFailure = { error: PreviewLoadError; url?: string }

/**
 * Reads the helper's `loaderror` value, `{"error": nsresult, "errorClass": n, "uri": "…"}`.
 * The helper is untrusted, so anything malformed is `other`, and a URL that isn't http or https is dropped.
 */
export const parseLoadError = (value: string): GeckoLoadFailure => {
  const parsed = parseJson(value)
  if (typeof parsed !== 'object' || parsed === null) {
    return { error: 'other' }
  }
  const { error, errorClass, uri } = parsed as Record<string, unknown>
  const url = typeof uri === 'string' && isSafeUrl(uri) ? uri : undefined
  return {
    error: isNumber(error) ? toLoadError(error, isNumber(errorClass) ? errorClass : 0) : 'other',
    ...(url && { url }),
  }
}
