/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { makeAuditEvent } from '../screens/audit-log/audit-event-fixtures'
import { targetIsActor } from './audit-event-labels'

const self = { actorType: 'user', actorId: 'u1', targetType: 'user', targetId: 'u1' } as const

describe('targetIsActor', () => {
  it('hides the target of a sign-in event, which is its own actor', () => {
    expect(targetIsActor(makeAuditEvent({ ...self, action: 'auth.sign_in' }))).toBe(true)
  })

  it('keeps the target of a change an admin made to themselves', () => {
    expect(targetIsActor(makeAuditEvent({ ...self, action: 'member.role_revoked' }))).toBe(false)
  })

  it('keeps the target when it is someone else', () => {
    expect(targetIsActor(makeAuditEvent({ ...self, action: 'auth.sign_in', targetId: 'u2' }))).toBe(false)
  })
})
