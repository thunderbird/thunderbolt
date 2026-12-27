/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { parseWaitlistEditId, waitlistEditId } from './waitlist-rules'

describe('waitlist selection ids', () => {
  it('round-trips a request id', () => {
    expect(parseWaitlistEditId(waitlistEditId('w1'))).toBe('w1')
  })

  it('reads nothing from a member id, another prefix or no selection', () => {
    expect(parseWaitlistEditId('user-1')).toBeNull()
    expect(parseWaitlistEditId('invite:w1')).toBeNull()
    expect(parseWaitlistEditId(null)).toBeNull()
  })
})
