/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { connectionEditId, domainEditId, parseSignInMethodId } from './sign-in-method-ids'

describe('parseSignInMethodId', () => {
  it('reads back the ids it writes', () => {
    expect(parseSignInMethodId(connectionEditId('c1'))).toEqual({ kind: 'connection', id: 'c1' })
    expect(parseSignInMethodId(domainEditId('d1'))).toEqual({ kind: 'domain', id: 'd1' })
  })

  it('keeps colons inside the id', () => {
    expect(parseSignInMethodId('connection:a:b')).toEqual({ kind: 'connection', id: 'a:b' })
  })

  it.each([null, '', 'new', 'new-domain', 'connection:', 'other:x'])('names nothing for %p', (value) => {
    expect(parseSignInMethodId(value)).toBeNull()
  })
})
