/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, mock, test } from 'bun:test'
import { requestPreview, subscribeToPreviewRequests } from './preview-requests'

describe('requestPreview', () => {
  test('is refused when no chat is listening', () => {
    expect(requestPreview({ url: 'https://a.example/', chatThreadId: 'a' })).toBe(false)
  })

  test('opens only in the chat the request came from', () => {
    const open = mock((url: string) => url)
    const unsubscribe = subscribeToPreviewRequests((request) => {
      if (request.chatThreadId !== 'a') {
        return false
      }
      open(request.url)
      return true
    })
    expect(requestPreview({ url: 'https://b.example/', chatThreadId: 'b' })).toBe(false)
    expect(requestPreview({ url: 'https://a.example/', chatThreadId: 'a' })).toBe(true)
    expect(open.mock.calls).toEqual([['https://a.example/']])
    unsubscribe()
    expect(requestPreview({ url: 'https://a.example/', chatThreadId: 'a' })).toBe(false)
  })
})
