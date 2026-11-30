/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createOrgResourceDenialRecorder, orgResourceDenialAuditBudget } from './audit'

describe('createOrgResourceDenialRecorder', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let recordDenial: ReturnType<typeof createOrgResourceDenialRecorder>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    recordDenial = createOrgResourceDenialRecorder(db)
  })

  afterEach(async () => {
    await cleanup()
  })

  const denials = () => db.select().from(auditEvent).where(eq(auditEvent.action, 'org_resource.access_denied'))

  it('records the refused member, the resource and the reason', async () => {
    await recordDenial({
      actor: { id: 'member-1', isAnonymous: false },
      target: { type: 'org_agent', id: 'agent-1' },
      reason: 'NOT_GRANTED',
    })
    expect(await denials()).toMatchObject([
      {
        outcome: 'denied',
        reason: 'NOT_GRANTED',
        actorType: 'user',
        actorId: 'member-1',
        targetType: 'org_agent',
        targetId: 'agent-1',
      },
    ])
  })

  it("caps one caller's recorded refusals, and not another's", async () => {
    const deny = (id: string) =>
      recordDenial({
        actor: { id, isAnonymous: false },
        target: { type: 'org_model', id: 'model-1' },
        reason: 'DISABLED',
      })
    for (let attempt = 0; attempt < orgResourceDenialAuditBudget.max + 3; attempt++) {
      await deny('member-noisy')
    }
    await deny('member-quiet')
    const rows = await denials()
    expect(rows.filter((row) => row.actorId === 'member-noisy')).toHaveLength(orgResourceDenialAuditBudget.max)
    expect(rows.filter((row) => row.actorId === 'member-quiet')).toHaveLength(1)
  })

  it('records nothing for an anonymous caller', async () => {
    await recordDenial({
      actor: { id: 'anonymous-1', isAnonymous: true },
      target: { type: 'org_model', id: 'model-1' },
      reason: 'NO_ACCESS',
    })
    expect(await denials()).toEqual([])
  })
})
