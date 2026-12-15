/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { toAddressUrl } from './address-url'

describe('toAddressUrl', () => {
  test('keeps an http or https URL', () => {
    expect(toAddressUrl('https://example.com/docs?q=1')).toBe('https://example.com/docs?q=1')
    expect(toAddressUrl('http://example.com')).toBe('http://example.com/')
  })

  test('adds https to a bare host, with or without a port', () => {
    expect(toAddressUrl('  example.com/docs ')).toBe('https://example.com/docs')
    expect(toAddressUrl('localhost:3000/app')).toBe('https://localhost:3000/app')
  })

  test('refuses other schemes', () => {
    expect(toAddressUrl('javascript:alert(1)')).toBeNull()
    expect(toAddressUrl('file:///etc/hosts')).toBeNull()
    expect(toAddressUrl('about:config')).toBeNull()
  })

  test('refuses empty input and search-like text', () => {
    expect(toAddressUrl('')).toBeNull()
    expect(toAddressUrl('   ')).toBeNull()
    expect(toAddressUrl('firefox release notes')).toBeNull()
  })
})
