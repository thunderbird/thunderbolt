/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { takeReportedUrl, toPageChange } from './gecko-events'

const event = (type: string, value = '') => ({ id: 1, type, value })

describe('toPageChange', () => {
  test('reports the location and title', () => {
    expect(toPageChange(event('location', 'https://a.example/'))).toEqual({ url: 'https://a.example/' })
    expect(toPageChange(event('title', 'A'))).toEqual({ title: 'A' })
  })

  test('reads which way the history can go', () => {
    expect(toPageChange(event('cangoback', 'true'))).toEqual({ canGoBack: true })
    expect(toPageChange(event('cangoback', 'false'))).toEqual({ canGoBack: false })
    expect(toPageChange(event('cangoforward', 'true'))).toEqual({ canGoForward: true })
    expect(toPageChange(event('cangoforward', 'false'))).toEqual({ canGoForward: false })
  })

  test('tracks a load from start to stop', () => {
    expect(toPageChange(event('pagestart'))).toEqual({ loading: true, progress: 0 })
    expect(toPageChange(event('progress', '55'))).toEqual({ progress: 55 })
    expect(toPageChange(event('pagestop'))).toEqual({ loading: false })
  })

  test('a new load clears the last failure', () => {
    expect(toPageChange(event('pagestart'))).toHaveProperty('loadError', undefined)
  })

  test('reports a failed load at its URL and drops the old title', () => {
    const value = JSON.stringify({ error: 0x804b001e, errorClass: 0, uri: 'https://missing.example/' })
    const change = toPageChange(event('loaderror', value))
    expect(change).toEqual({ loadError: 'unknownHost', loading: false, url: 'https://missing.example/' })
    expect(change).toHaveProperty('title', undefined)
  })

  test('treats anything but secure as insecure', () => {
    expect(toPageChange(event('security', 'secure'))).toEqual({ security: 'secure' })
    expect(toPageChange(event('security', 'insecure'))).toEqual({ security: 'insecure' })
    expect(toPageChange(event('security', ''))).toEqual({ security: 'insecure' })
  })

  test('ignores events that are not about the page', () => {
    expect(toPageChange(event('newtab', 'https://b.example/'))).toBeNull()
    expect(toPageChange(event('crash'))).toBeNull()
  })
})

describe('takeReportedUrl', () => {
  const a = 'https://a.example/'
  const b = 'https://b.example/'
  const c = 'https://c.example/'

  test('treats an address the page never reported as new', () => {
    expect(takeReportedUrl([], a)).toBeNull()
    expect(takeReportedUrl([a, b], c)).toBeNull()
  })

  test('recognizes an older report rendered after a newer one arrived', () => {
    expect(takeReportedUrl([a, b], a)).toEqual([b])
  })

  test('consumes every report up to the rendered one', () => {
    expect(takeReportedUrl([a, b, c], c)).toEqual([])
  })

  test('consumes only the first of repeated reports', () => {
    expect(takeReportedUrl([a, b, a], a)).toEqual([b, a])
  })
})
