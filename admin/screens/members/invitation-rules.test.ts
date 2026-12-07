/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import type { Invitation } from '@shared/admin-api'
import { invitationEditId, isExpiredInvitation, parseInvitationEditId } from './invitation-rules'

describe('parseInvitationEditId', () => {
  it('reads back its own ids, and nothing else', () => {
    expect(parseInvitationEditId(invitationEditId('i1'))).toBe('i1')
    expect(parseInvitationEditId('link:r1')).toBeNull()
    expect(parseInvitationEditId('user-1')).toBeNull()
    expect(parseInvitationEditId(null)).toBeNull()
  })
})

describe('isExpiredInvitation', () => {
  const now = Date.parse('2026-11-20T00:00:00Z')
  const invitation = (status: Invitation['status'], expiresAt: string) => ({ status, expiresAt }) as Invitation

  it('is true only for a pending invitation at or past its expiry', () => {
    expect(isExpiredInvitation(invitation('pending', '2026-11-19T00:00:00Z'), now)).toBe(true)
    expect(isExpiredInvitation(invitation('pending', '2026-11-20T00:00:00Z'), now)).toBe(true)
    expect(isExpiredInvitation(invitation('pending', '2026-11-21T00:00:00Z'), now)).toBe(false)
    expect(isExpiredInvitation(invitation('accepted', '2026-11-19T00:00:00Z'), now)).toBe(false)
  })
})
