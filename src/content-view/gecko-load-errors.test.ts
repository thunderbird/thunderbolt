/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { parseLoadError, toLoadError } from './gecko-load-errors'

// Values printed by Gecko's own error list (xpcom/base/ErrorList.py), not derived the way the code does.
const nsErrorOffline = 0x804b0010
const nsErrorUnknownHost = 0x804b001e
const nsErrorConnectionRefused = 0x804b000d
const nsErrorNetTimeout = 0x804b000e
const nsErrorBadHstsCert = 0x804b0059
const nsErrorPortAccessNotAllowed = 0x804b0013
const nsErrorPhishingUri = 0x805d001f
const nsErrorMalwareUri = 0x805d001e
// SEC_ERROR_UNKNOWN_ISSUER and SSL_ERROR_NO_CYPHER_OVERLAP, both in the security module (21).
const secErrorUnknownIssuer = 0x805a1ff3
const sslErrorNoCypherOverlap = 0x805a2ff6
const nsErrorFailure = 0x80004005

describe('toLoadError', () => {
  test('groups network failures by what the user can do', () => {
    expect(toLoadError(nsErrorOffline, 0)).toBe('offline')
    expect(toLoadError(nsErrorUnknownHost, 0)).toBe('unknownHost')
    expect(toLoadError(nsErrorConnectionRefused, 0)).toBe('connection')
    expect(toLoadError(nsErrorNetTimeout, 0)).toBe('connection')
    expect(toLoadError(nsErrorPortAccessNotAllowed, 0)).toBe('blocked')
  })

  test('tells a bad certificate from a failed secure connection by the error class', () => {
    expect(toLoadError(secErrorUnknownIssuer, 2)).toBe('certificate')
    expect(toLoadError(sslErrorNoCypherOverlap, 1)).toBe('secureConnection')
    expect(toLoadError(nsErrorBadHstsCert, 0)).toBe('certificate')
  })

  test('reports Safe Browsing blocks as dangerous', () => {
    expect(toLoadError(nsErrorPhishingUri, 0)).toBe('dangerous')
    expect(toLoadError(nsErrorMalwareUri, 0)).toBe('dangerous')
  })

  test('falls back to other', () => {
    expect(toLoadError(nsErrorFailure, 0)).toBe('other')
    expect(toLoadError(secErrorUnknownIssuer, 0)).toBe('other')
  })

  test('reads codes that arrive as negative 32-bit numbers', () => {
    expect(toLoadError(nsErrorOffline | 0, 0)).toBe('offline')
  })
})

describe('parseLoadError', () => {
  test("reads the helper's codes and the failed URL", () => {
    expect(
      parseLoadError(JSON.stringify({ error: nsErrorUnknownHost, errorClass: 0, uri: 'https://a.example/' })),
    ).toEqual({ error: 'unknownHost', url: 'https://a.example/' })
    expect(parseLoadError(JSON.stringify({ error: secErrorUnknownIssuer, errorClass: 2 }))).toEqual({
      error: 'certificate',
    })
  })

  test('treats a missing error class as none', () => {
    expect(parseLoadError(JSON.stringify({ error: nsErrorOffline })).error).toBe('offline')
  })

  test('drops a URL that is not a web page', () => {
    expect(parseLoadError(JSON.stringify({ error: nsErrorOffline, uri: 'file:///etc/hosts' }))).toEqual({
      error: 'offline',
    })
    expect(parseLoadError(JSON.stringify({ error: nsErrorOffline, uri: '' }))).toEqual({ error: 'offline' })
  })

  test('treats anything malformed as other', () => {
    for (const value of ['', 'not json', 'null', '"offline"', JSON.stringify({ error: 'offline' })]) {
      expect(parseLoadError(value).error).toBe('other')
    }
  })
})
