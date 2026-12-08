/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { toPageChange } from './gecko-events'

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
