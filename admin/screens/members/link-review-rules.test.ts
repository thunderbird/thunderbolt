/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { linkReviewEditId, parseLinkReviewEditId } from './link-review-rules'

describe('parseLinkReviewEditId', () => {
  it('reads back its own ids, and nothing else', () => {
    expect(parseLinkReviewEditId(linkReviewEditId('r1'))).toBe('r1')
    expect(parseLinkReviewEditId('invite:i1')).toBeNull()
    expect(parseLinkReviewEditId('user-1')).toBeNull()
    expect(parseLinkReviewEditId(null)).toBeNull()
  })
})
