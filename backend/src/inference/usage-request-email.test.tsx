/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import { memberRoleGrant, membershipSource, orgMembership } from '@/db/schema'
import { findMembershipId } from '@/identity/admin/groups'
import type { SendEmailParams } from '@/lib/resend'
import { createTestDb } from '@/test-utils/db'
import { grantTestAdmin, insertTestUsers } from '@/test-utils/identity'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { render } from 'react-email'
import { notifyUsageRequest } from './usage-request-email'

describe('usage request notifications', () => {
  let harness: Awaited<ReturnType<typeof createTestDb>>
  const email = 'member@example.test'
  const skip = () => false
  const addAdmin = async (id: string) => {
    await insertTestUsers(harness.db, { id, name: id, email: `${id}@example.test` })
    await grantTestAdmin(harness.db, id)
    return findMembershipId(harness.db, id)
  }

  beforeEach(async () => {
    harness = await createTestDb()
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  it('notifies both active admins separately even if the first delivery fails', async () => {
    await addAdmin('member')
    const bootstrap = await addAdmin('bootstrap')
    const blocked = await addAdmin('blocked')
    const removed = await addAdmin('removed')
    const revoked = await addAdmin('revoked')
    await harness.db
      .update(memberRoleGrant)
      .set({ source: 'bootstrap' })
      .where(eq(memberRoleGrant.membershipId, bootstrap))
    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, blocked))
    await harness.db
      .update(membershipSource)
      .set({ status: 'removed' })
      .where(eq(membershipSource.membershipId, removed))
    await harness.db.delete(memberRoleGrant).where(eq(memberRoleGrant.membershipId, revoked))
    const attempted: SendEmailParams[] = []
    const send = async (message: SendEmailParams) => {
      attempted.push(message)
      if (attempted.length === 1) {
        throw new Error('failure with private details')
      }
      return { id: 'sent' }
    }
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await notifyUsageRequest(harness.db, email, 'de', { skip, send })
      expect(errors.mock.calls).toEqual([['Usage request notification failed: delivery']])
    } finally {
      errors.mockRestore()
    }
    expect(attempted.map(({ to }) => to).sort()).toEqual(['bootstrap@example.test', email])
    const html = await render(attempted[1].react)
    expect(html).toContain('lang="de"')
    expect(html).toContain(email)
    expect(html).toContain(new URL('/admin/usage?tab=limits', getSettings().appUrl).href)
    expect(html).toContain(attempted[1].subject)
  })

  it('excludes an admin revoked between the initial grant lookup and the role refresh', async () => {
    const membershipId = await addAdmin('revoked')
    const send = mock(async () => ({ id: 'sent' }))
    const query = harness.client.query.bind(harness.client)
    const lookup = spyOn(harness.client, 'query').mockImplementationOnce(
      async <T,>(...args: Parameters<typeof query>) => {
        const grants = await query<T>(...args)
        await harness.db.delete(memberRoleGrant).where(eq(memberRoleGrant.membershipId, membershipId))
        return grants
      },
    )
    try {
      await notifyUsageRequest(harness.db, email, 'en', { skip, send })
      expect(await harness.db.$count(memberRoleGrant)).toBe(0)
      expect(send).not.toHaveBeenCalled()
    } finally {
      lookup.mockRestore()
    }
  })

  it.each([null, 'de-AT', 'en-XA'])('falls back to English for %s', async (language) => {
    await addAdmin('admin')
    const sent: SendEmailParams[] = []
    await notifyUsageRequest(harness.db, email, language, {
      skip,
      send: async (message) => {
        sent.push(message)
        return { id: 'sent' }
      },
    })
    expect(sent).toHaveLength(1)
    expect(await render(sent[0].react)).toContain('lang="en"')
    expect(sent[0].subject).toContain('Request for more usage in ')
  })

  it('keeps query details out of the log when the admin lookup fails', async () => {
    const send = mock(async () => ({ id: 'sent' }))
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await harness.db.execute(sql`alter table ${memberRoleGrant} rename to hidden_grants`)
      await notifyUsageRequest(harness.db, email, 'en', { skip, send })
      expect(errors.mock.calls).toEqual([['Usage request notification failed: preparation']])
      expect(send).not.toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
  })

  it('skips mail when there are no admins or delivery is disabled or misconfigured', async () => {
    const send = mock(async () => ({ id: 'sent' }))
    await notifyUsageRequest(harness.db, email, 'en', { skip, send })
    await addAdmin('admin')
    await notifyUsageRequest(harness.db, email, 'en', { send })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await notifyUsageRequest(harness.db, email, 'en', {
        skip: () => {
          throw new Error('Email service not configured')
        },
        send,
      })
      expect(errors.mock.calls).toEqual([['Usage request notification failed: preparation']])
    } finally {
      errors.mockRestore()
    }
    expect(send).not.toHaveBeenCalled()
  })
})
