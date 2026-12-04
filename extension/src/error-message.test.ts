/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { describeError } from './error-message'

const origin = 'safari-web-extension://ABC'

describe('describeError', () => {
  it('passes ordinary errors through', () => {
    expect(describeError(new Error('Network down'), origin)).toBe('Network down')
  })

  it('names the origin when the backend rejects it', () => {
    expect(describeError(new Error('Forbidden'), origin)).toContain(origin)
    expect(describeError(new Error('Invalid origin'), origin)).toContain('CORS_ORIGINS and TRUSTED_ORIGINS')
  })

  it('accepts non-Error values', () => {
    expect(describeError('boom', origin)).toBe('boom')
  })
})
